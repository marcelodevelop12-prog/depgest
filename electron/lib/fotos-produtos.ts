import { readFile, stat } from 'fs/promises'
import path from 'path'
import { getDb } from '../database'

function tipoImagem(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.toString('ascii', 0, 6) === 'GIF87a' || bytes.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
}

export async function servirFotoProduto(request: Request): Promise<Response> {
  if (request.method !== 'GET') return new Response(null, { status: 405 })

  const { hostname, pathname } = new URL(request.url)
  const id = Number(/^\/([1-9]\d*)$/.exec(pathname)?.[1])
  if (hostname !== 'produto' || !Number.isSafeInteger(id)) return new Response(null, { status: 404 })

  const produto = getDb().prepare('SELECT foto_path FROM produtos WHERE id = ?').get(id) as
    { foto_path: string | null } | undefined
  const arquivo = produto?.foto_path
  if (!arquivo || !path.isAbsolute(arquivo) || arquivo.startsWith('\\\\') || arquivo.startsWith('//')) {
    return new Response(null, { status: 404 })
  }

  try {
    if (!(await stat(arquivo)).isFile()) return new Response(null, { status: 404 })
    const bytes = await readFile(arquivo)
    const tipo = tipoImagem(bytes)
    if (!tipo) return new Response(null, { status: 415 })
    return new Response(new Uint8Array(bytes), {
      headers: { 'Content-Type': tipo, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' },
    })
  } catch {
    return new Response(null, { status: 404 })
  }
}
