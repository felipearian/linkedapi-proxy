import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';

// Vaga de quem cancelou (F2.52). A conta pausada segue existindo na origem e
// contando em seatsInUse. O lado perigoso e apagar a conta de quem voltou a
// pagar: na duvida, NAO apaga.

const DIA = 24 * 60 * 60 * 1000;
const haDias = (n: number) => new Date(Date.now() - n * DIA).toISOString();

interface Conta { id: string; tenant_id: string; unipile_account_id: string; status: string }
interface Assinatura {
  tenant_id: string;
  status: string;
  access_until: string | null;
  return_reserved_until: string | null;
}

let contas: Conta[] = [];
let assinaturas: Assinatura[] = [];
let naOrigem: string[] = [];
let statusOrigem: Record<string, number> = {};
let aoConsultarAssinatura: (consulta: number) => void = () => undefined;
let consultas = 0;
let apagarNoBancoFalha = false;

// Filtro do PostgREST, so os operadores que esta rotina usa.
function bate(linha: object, filtros: Record<string, string>): boolean {
  return Object.entries(filtros).every(([campo, f]) => {
    if (['select', 'limit', 'order'].includes(campo)) return true;
    const valor = (linha as Record<string, unknown>)[campo];
    if (f.startsWith('eq.')) return valor === f.slice(3);
    if (f.startsWith('in.(')) return f.slice(4, -1).split(',').includes(String(valor));
    if (f.startsWith('lt.')) return typeof valor === 'string' && valor < f.slice(3);
    throw new Error(`operador fora do teste: ${campo}=${f}`);
  });
}

vi.mock('../src/lib/supabase', () => ({
  supabaseSelect: vi.fn(async (_e: Env, tabela: string, filtros: Record<string, string>) => {
    if (tabela === 'connected_accounts') {
      return contas.map((c) => ({ provider: 'linkedin', ...c })).filter((c) => bate(c, filtros));
    }
    consultas += 1;
    aoConsultarAssinatura(consultas);
    return assinaturas.filter((a) => bate(a, filtros));
  }),
  supabaseUpdate: vi.fn(async () => []),
  supabaseDelete: vi.fn(async (_e: Env, _t: string, filtros: Record<string, string>) => {
    if (apagarNoBancoFalha) throw new Error('supabase_delete_failed:503');
    contas = contas.filter((c) => !bate(c, filtros));
  }),
}));

vi.mock('../src/lib/unipile', () => ({
  listAccounts: vi.fn(),
  deleteAccount: vi.fn(async (_e: Env, id: string) => {
    const status = statusOrigem[id] ?? (naOrigem.includes(id) ? 200 : 404);
    if (status === 0) throw new Error('rede');
    if (status === 200) naOrigem = naOrigem.filter((x) => x !== id);
    return new Response(null, { status });
  }),
}));

vi.mock('../src/lib/asaas', () => ({
  cancelCardCheckout: vi.fn(),
  listPayments: vi.fn(),
  pixAutomaticAuthorizationStatus: vi.fn(),
  cancelPixAutomaticAuthorization: vi.fn(),
}));

import { liberarVagasDeCancelados } from '../src/lib/limpeza';
import { deleteAccount } from '../src/lib/unipile';

const env = {} as Env;

function cliente(t: string, assinatura: Partial<Assinatura> = {}, status = 'paused') {
  contas.push({ id: `row_${t}`, tenant_id: t, unipile_account_id: `acc_${t}`, status });
  assinaturas.push({
    tenant_id: t, status: 'canceled', access_until: haDias(31), return_reserved_until: null,
    ...assinatura,
  });
  naOrigem.push(`acc_${t}`);
}
const noBanco = () => contas.map((c) => c.tenant_id);

describe('liberarVagasDeCancelados (F2.52)', () => {
  beforeEach(() => {
    contas = [];
    assinaturas = [];
    naOrigem = [];
    statusOrigem = {};
    consultas = 0;
    aoConsultarAssinatura = () => undefined;
    apagarNoBancoFalha = false;
    vi.mocked(deleteAccount).mockClear();
  });

  it('cancelado ha mais de 30 dias do fim do periodo pago: sai da origem e do banco', async () => {
    cliente('a');
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(naOrigem).toEqual([]);
    expect(noBanco()).toEqual([]);
  });

  it('conta desconectada de quem cancelou tambem prende a vaga, e tambem sai', async () => {
    cliente('a', {}, 'disconnected');
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(noBanco()).toEqual([]);
  });

  it.each([
    ['cancelado ha menos de 30 dias', { access_until: haDias(29) }, 'paused'],
    ['cancelado ainda no periodo pago', { access_until: haDias(-5) }, 'active'],
    ['cancelado sem fim de periodo', { access_until: null }, 'paused'],
    ['em dia', { status: 'active' }, 'disconnected'],
    ['em atraso', { status: 'overdue' }, 'paused'],
    ['conta ainda ativa', {}, 'active'],
    ['pagamento de volta em aberto', { return_reserved_until: haDias(-0.01) }, 'paused'],
    ['reserva de volta vencida ha 6 dias', { return_reserved_until: haDias(6) }, 'paused'],
  ] as const)('%s: nao apaga nada', async (_nome, assinatura, status) => {
    cliente('a', assinatura, status);
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(noBanco()).toEqual(['a']);
  });

  it('tenant do operador, sem assinatura: nao apaga', async () => {
    cliente('a');
    assinaturas = [];
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it('reserva de volta vencida ha mais de 7 dias nao segura a vaga', async () => {
    cliente('a', { return_reserved_until: haDias(8) });
    expect(await liberarVagasDeCancelados(env)).toBe(1);
  });

  it('voltou a pagar entre a busca e o apagar: a conta fica', async () => {
    cliente('a');
    aoConsultarAssinatura = (n) => {
      if (n === 2) assinaturas[0]!.status = 'active';
    };
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(noBanco()).toEqual(['a']);
  });

  it.each([['erro 503', 503], ['recusa 403', 403], ['rede', 0]])(
    'origem com %s: a linha fica, para tentar na proxima hora',
    async (_nome, status) => {
      cliente('a');
      statusOrigem = { acc_a: status };
      expect(await liberarVagasDeCancelados(env)).toBe(0);
      expect(noBanco()).toEqual(['a']);
    },
  );

  it('banco falhou depois da origem: a hora seguinte recebe 404 e termina', async () => {
    cliente('a');
    apagarNoBancoFalha = true;
    expect(await liberarVagasDeCancelados(env)).toBe(0);
    expect(noBanco()).toEqual(['a']);
    apagarNoBancoFalha = false;
    expect(await liberarVagasDeCancelados(env)).toBe(1);
    expect(noBanco()).toEqual([]);
  });

  it('no maximo 2 contas por rodada: o cron divide 50 subrequests', async () => {
    for (const t of ['a', 'b', 'c', 'd', 'e']) cliente(t);
    expect(await liberarVagasDeCancelados(env)).toBe(2);
    expect(noBanco()).toHaveLength(3);
  });

  it('contas que a origem sempre recusa nao travam a fila', async () => {
    for (const t of ['a', 'b', 'c', 'boa']) cliente(t);
    statusOrigem = { acc_a: 403, acc_b: 403, acc_c: 403 };
    // Ordem sorteada: a chance de a boa nunca sair em 40 rodadas e 1 em 2^40.
    for (let i = 0; i < 40 && noBanco().includes('boa'); i++) await liberarVagasDeCancelados(env);
    expect(noBanco()).toEqual(['a', 'b', 'c']);
  });
});
