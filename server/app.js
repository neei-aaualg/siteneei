import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, HarmCategory, HarmBlockThreshold } from '@google/genai';
import { handleActivitiesApi, readRawBody } from './api.js';
import { handleShopApi } from './shopApi.js';
import { handleChurrascoApi } from './churrascoApi.js';
import { setSecurityHeaders } from './security.js';
import { createRateLimitGuard } from './rateLimitPolicy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_BUILD_DIR = path.resolve(__dirname, '..', 'build');
export const MAX_ANALYZE_CODE_LENGTH = 5000;
export const MAX_ANALYZE_BODY_BYTES = 32 * 1024;
export const ANALYZE_LANGUAGES = new Set(['c', 'java']);
export const GEMINI_MODEL = 'gemini-3.6-flash';

export const FORBIDDEN_PATTERNS = [
  'system(',
  'exec(',
  'fork(',
  'popen(', // Processos C/C++
  'Runtime.getRuntime',
  'ProcessBuilder', // Processos Java
  'upload',
  'download',
  'socket',
  'http',
  'ftp', // Rede
  'while(1)',
  'while(true)',
  'for(;;)', // Loops infinitos óbvios
  '/etc/passwd',
  '/bin/sh',
  'cmd.exe', // Acesso ao sistema de ficheiros
];

export const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const STATIC_ASSET_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.gif',
  '.ico',
  '.css',
  '.js',
  '.mjs',
  '.woff',
  '.woff2',
  '.ttf',
  '.json',
]);
const IMAGE_EXTENSIONS = new Set(['.webp', '.png', '.jpg', '.jpeg', '.svg', '.ico']);

// Alternativas tentadas, por ordem, quando uma imagem pedida não existe
const IMAGE_FALLBACKS = {
  '.jpeg': ['.webp', '.png', '.jpg'],
  '.png': ['.webp', '.jpeg', '.jpg'],
  '.jpg': ['.webp', '.png', '.jpeg'],
};

const ANALYZE_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    status: { type: 'STRING', enum: ['SUCCESS', 'ERROR', 'SECURITY_VIOLATION'] },
    output: { type: 'STRING' },
    details: { type: 'STRING' },
    hint: { type: 'STRING' },
  },
  required: ['status', 'output', 'details', 'hint'],
};

const SAFETY_SETTINGS = [
  HarmCategory.HARM_CATEGORY_HARASSMENT,
  HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_MEDIUM_AND_ABOVE }));

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

export function containsForbiddenPattern(code) {
  const cleanCode = code.replace(/\s/g, '');
  return FORBIDDEN_PATTERNS.some((pattern) => cleanCode.includes(pattern));
}

// Apenas strings, truncadas, entram no prompt (evita prompts gigantes e "[object Object]")
function contextText(value, max = 500) {
  return typeof value === 'string' ? value.substring(0, max) : '';
}

export function buildAnalyzePrompt(code, language, rawContext = {}) {
  const context = {
    hasError: Boolean(rawContext.hasError),
    errorMessage: contextText(rawContext.errorMessage, 1000),
    output: contextText(rawContext.output),
    expected: contextText(rawContext.expected),
    input: contextText(rawContext.input),
  };
  let promptInstruction;
  if (context.hasError) {
    promptInstruction = `
        O código FALHOU na execução real.
        Erro reportado: "${context.errorMessage}"
        Output parcial: "${context.output}"
        TAREFA: Explica o erro de compilação ou execução em Português de Portugal.
        `;
  } else if (context.output !== context.expected) {
    promptInstruction = `
        O código correu mas o output está INCORRETO.
        Output Obtido: "${context.output}"
        Output Esperado: "${context.expected}"
        TAREFA: Explica a falha lógica.
        `;
  } else {
    promptInstruction = `
        O servidor de execução está indisponível. Simula a execução e age como compilador.
        Caso de Teste - Input: "${context.input}" | Esperado: "${context.expected}"
        `;
  }

  return `
        Atua como um Tutor de Programação paciente para estudantes universitários (NEEI UAlg).
        Responde sempre em PORTUGUÊS DE PORTUGAL (pt-PT).
        Sê conciso e pedagógico. Não dês a solução completa, dá dicas.

        Linguagem: ${language === 'c' ? 'C (GCC)' : 'Java (OpenJDK)'}

        ${promptInstruction}

        CÓDIGO DO ALUNO:
        \`\`\`${language}
        ${code}
        \`\`\`
      `;
}

/**
 * POST /api/analyze — Tutor Quack (Gemini). `createAi` permite injetar o cliente em testes.
 */
export function createAnalyzeHandler({ createAi = (apiKey) => new GoogleGenAI({ apiKey }) } = {}) {
  return async function handleAnalyze(req, res) {
    let body;
    try {
      const raw = await readRawBody(req, MAX_ANALYZE_BODY_BYTES);
      body = JSON.parse(raw || '{}');
    } catch (err) {
      const status = err.statusCode === 413 ? 413 : 400;
      return sendJson(res, status, { status: 'ERROR', details: 'Pedido inválido.' });
    }

    const { code, language = 'java', context } = body || {};

    if (!code || typeof code !== 'string') {
      return sendJson(res, 400, { status: 'ERROR', details: 'Código inválido.' });
    }

    if (!ANALYZE_LANGUAGES.has(language)) {
      return sendJson(res, 400, { status: 'ERROR', details: 'Linguagem não suportada.' });
    }

    if (code.length > MAX_ANALYZE_CODE_LENGTH) {
      return sendJson(res, 400, {
        status: 'ERROR',
        details: 'O código é demasiado longo para análise (máx 5000 caracteres).',
        hint: 'Tenta analisar funções mais pequenas individualmente.',
      });
    }

    if (containsForbiddenPattern(code)) {
      return sendJson(res, 200, {
        status: 'SECURITY_VIOLATION',
        output: '',
        details: 'ERRO DE SEGURANÇA: O código contém chamadas de sistema ou padrões proibidos.',
        hint: 'Remove chamadas ao sistema, acesso a rede ou ficheiros.',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
    if (!apiKey) {
      return sendJson(res, 500, {
        status: 'ERROR',
        details: 'Erro de configuração no servidor (GEMINI_API_KEY em falta).',
        hint: 'Configura a variável GEMINI_API_KEY nas configurações da aplicação no Coolify.',
      });
    }

    try {
      const ai = createAi(apiKey);
      const safeContext = context && typeof context === 'object' ? context : {};
      const result = await ai.models.generateContent({
        model: GEMINI_MODEL,
        contents: buildAnalyzePrompt(code, language, safeContext),
        config: {
          responseMimeType: 'application/json',
          responseSchema: ANALYZE_RESPONSE_SCHEMA,
          safetySettings: SAFETY_SETTINGS,
        },
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(result.text);
    } catch (error) {
      console.error('API Error:', error);
      sendJson(res, 500, {
        status: 'ERROR',
        details: 'Erro interno ao processar o pedido com a IA.',
        hint: 'Tenta novamente dentro de alguns momentos.',
      });
    }
  };
}

function cacheControlFor(resolvedPath, buildDir) {
  const ext = path.extname(resolvedPath).toLowerCase();
  const inAssets = resolvedPath.startsWith(path.join(buildDir, 'assets') + path.sep);
  if (inAssets && (ext === '.js' || ext === '.css')) return 'public, max-age=31536000, immutable';
  if (IMAGE_EXTENSIONS.has(ext)) return 'public, max-age=2592000, stale-while-revalidate=86400';
  if (inAssets) return 'public, max-age=3600, stale-while-revalidate=86400';
  return 'no-cache';
}

export function serveStaticFile(req, res, filePath, buildDir = DEFAULT_BUILD_DIR) {
  // Negociação de WebP: serve a versão .webp se o browser a aceitar e o ficheiro existir
  const initialExt = path.extname(filePath).toLowerCase();
  let resolvedPath = filePath;
  if (IMAGE_FALLBACKS[initialExt] && String(req.headers.accept || '').includes('image/webp')) {
    const webpCandidate = filePath.slice(0, -initialExt.length) + '.webp';
    if (fs.existsSync(webpCandidate)) resolvedPath = webpCandidate;
  }

  fs.stat(resolvedPath, (err, stats) => {
    if (err || !stats.isFile()) {
      const ext = path.extname(resolvedPath).toLowerCase();
      const inAssets = resolvedPath.startsWith(path.join(buildDir, 'assets') + path.sep);
      if (STATIC_ASSET_EXTENSIONS.has(ext) || inAssets) {
        return sendText(res, 404, '404 Not Found');
      }

      // Fallback para index.html nas rotas da SPA (React Router)
      return fs.readFile(path.join(buildDir, 'index.html'), (readErr, content) => {
        if (readErr) {
          return sendText(
            res,
            500,
            'Erro 500: index.html não encontrado. Executaste "npm run build"?'
          );
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(content);
      });
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': cacheControlFor(resolvedPath, buildDir),
    };
    if (resolvedPath !== filePath) headers['Vary'] = 'Accept';

    res.writeHead(200, headers);
    fs.createReadStream(resolvedPath).pipe(res);
  });
}

/**
 * Resolve o caminho de um ficheiro estático dentro de `buildDir`, ou `null` se tentar sair dele.
 */
export function resolveStaticPath(pathname, buildDir = DEFAULT_BUILD_DIR) {
  const cleanPathname = pathname.startsWith('/public/')
    ? pathname.slice('/public'.length)
    : pathname;
  if (cleanPathname === '/' || cleanPathname === '') return path.join(buildDir, 'index.html');

  let safePath = path.normalize(path.join(buildDir, cleanPathname));
  if (safePath !== buildDir && !safePath.startsWith(buildDir + path.sep)) return null;

  const ext = path.extname(safePath).toLowerCase();
  if (IMAGE_FALLBACKS[ext] && !fs.existsSync(safePath)) {
    const base = safePath.slice(0, -ext.length);
    const alternative = IMAGE_FALLBACKS[ext].map((e) => base + e).find((p) => fs.existsSync(p));
    if (alternative) safePath = alternative;
  }
  return safePath;
}

function isShopRoute(pathname) {
  return (
    pathname.startsWith('/api/shop/') ||
    pathname.startsWith('/api/admin/shop/') ||
    pathname === '/api/webhooks/stripe' ||
    pathname === '/api/webhooks/ifthenpay'
  );
}

function isChurrascoRoute(pathname) {
  return pathname.startsWith('/api/churrasco') || pathname.startsWith('/api/admin/churrasco');
}

function isActivitiesRoute(pathname) {
  return (
    pathname.startsWith('/api/activities') ||
    pathname.startsWith('/api/admin/') ||
    pathname.startsWith('/api/collaborators') ||
    pathname.startsWith('/api/jobs') ||
    pathname === '/api/config'
  );
}

/**
 * Cria o handler HTTP da aplicação. Todas as dependências são injetáveis para testes.
 */
export function createRequestHandler({
  buildDir = DEFAULT_BUILD_DIR,
  rateLimitGuard = createRateLimitGuard(),
  handlers = {},
  analyzeHandler = createAnalyzeHandler(),
} = {}) {
  const shop = handlers.shop || handleShopApi;
  const churrasco = handlers.churrasco || handleChurrascoApi;
  const activities = handlers.activities || handleActivitiesApi;

  async function route(req, res) {
    setSecurityHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    let pathname;
    try {
      url = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendText(res, 400, 'Bad Request');
    }

    if (pathname === '/health' || pathname === '/api/health') {
      return sendJson(res, 200, { status: 'healthy', timestamp: new Date().toISOString() });
    }

    if (rateLimitGuard(req, res, pathname)) return;

    if (isShopRoute(pathname) && (await shop(req, res, pathname, url.searchParams)) !== false) {
      return;
    }
    if (
      isChurrascoRoute(pathname) &&
      (await churrasco(req, res, pathname, url.searchParams)) !== false
    ) {
      return;
    }
    if (isActivitiesRoute(pathname) && (await activities(req, res, pathname)) !== false) {
      return;
    }

    if (pathname === '/api/analyze') {
      if (req.method === 'POST') return analyzeHandler(req, res);
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Endpoint não encontrado' });
    }

    const safePath = resolveStaticPath(pathname, buildDir);
    if (!safePath) return sendText(res, 403, 'Forbidden');
    serveStaticFile(req, res, safePath, buildDir);
  }

  return async function handleRequest(req, res) {
    try {
      await route(req, res);
    } catch (err) {
      // Último recurso: nunca deixar uma exceção derrubar o processo
      console.error('[HTTP] Erro não tratado:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Erro interno no servidor' });
      } else {
        res.end();
      }
    }
  };
}

export function createAppServer(options = {}) {
  return http.createServer(createRequestHandler(options));
}

export function resolveListenOptions(env = process.env) {
  return {
    port: Number.parseInt(env.PORT || '3000', 10),
    host: env.HOST || '0.0.0.0',
  };
}

export function startServer({ port, host, ...options } = {}) {
  const defaults = resolveListenOptions();
  port ??= defaults.port;
  host ??= defaults.host;
  const server = createAppServer(options);
  server.listen(port, host, () => {
    console.log(`> NEEI Web Portal running at http://${host}:${port}`);
    console.log(`> Serving static files from: ${options.buildDir || DEFAULT_BUILD_DIR}`);
  });
  return server;
}
