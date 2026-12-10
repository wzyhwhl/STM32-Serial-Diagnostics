const { createReadStream, existsSync, statSync } = require('node:fs')
const { createServer } = require('node:http')
const { resolve, relative, isAbsolute, extname, sep } = require('node:path')
const { execFile } = require('node:child_process')

const root = resolve(__dirname, 'dist')
const port = Number(process.env.SERIAL_ASSISTANT_PORT || 17386)
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
}

if (!existsSync(resolve(root, 'index.html'))) {
  console.error('Missing dist/index.html. Build or extract the complete package before running.')
  process.exit(1)
}

createServer((request, response) => {
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)
    const file = resolve(root, pathname === '/' ? 'index.html' : '.' + pathname)
    const fromRoot = relative(root, file)
    if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
      response.writeHead(403).end()
      return
    }
    const info = statSync(file, { throwIfNoEntry: false })
    if (!info?.isFile()) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      'Content-Type': types[extname(file)] || 'application/octet-stream',
      'Content-Length': info.size,
      'X-Content-Type-Options': 'nosniff',
    })
    if (request.method === 'HEAD')
      response.end()
    else
      createReadStream(file).on('error', () => response.destroy()).pipe(response)
  }
  catch {
    response.writeHead(400).end()
  }
}).on('error', (error) => {
  console.error(error.message)
  process.exitCode = 1
}).listen(port, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + port
  console.log('SerialAssistant: ' + url)
  if (process.platform === 'win32' && process.argv.includes('--open'))
    execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true })
})
