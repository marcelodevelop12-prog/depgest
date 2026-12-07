export function dataLocal(date = new Date()): string {
  const mes = String(date.getMonth() + 1).padStart(2, '0')
  const dia = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${mes}-${dia}`
}

export function interpretarData(date: string | Date): Date {
  if (typeof date !== 'string') return date
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return new Date(`${date}T00:00:00`)
  // O SQLite grava timestamps com datetime('now') em UTC, sem sufixo.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(date)) return new Date(date.replace(' ', 'T') + 'Z')
  return new Date(date)
}
