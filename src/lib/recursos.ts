// D7: sem Recruiter/Sales Navigator/caixas de organizacao. Excecao (F2.51): o
// tenant listado em SALES_NAVIGATOR_TENANTS conecta com Sales Navigator.
// Sem a variavel, nada muda para ninguem.
export function recursosDesligados(tenantId: string, liberados?: string): string[] {
  const comSales = (liberados ?? '').split(/[\s,]+/).includes(tenantId);
  return [
    'linkedin_recruiter',
    ...(comSales ? [] : ['linkedin_sales_navigator']),
    'linkedin_organizations_mailboxes',
  ];
}
