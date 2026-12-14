export interface ExportRow {
  id: string;
  name: string | null | undefined;
  amount: number;
}

export function exportRowsToCsv(rows: ExportRow[]): string {
  console.debug(`[export] serializing ${rows.length} rows to CSV`);
  const header = 'id,name,amount';
  const body = rows.map((row) => {
    const safeName = (row.name ?? '').replaceAll(',', ' ');
    return `${row.id},${safeName},${row.amount}`;
  });
  return [header, ...body].join('\n');
}
