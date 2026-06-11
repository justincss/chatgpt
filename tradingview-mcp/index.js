#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import CDP from 'chrome-remote-interface';

const CDP_HOST = process.env.CDP_HOST || '127.0.0.1';
const CDP_PORT = parseInt(process.env.CDP_PORT || '9222', 10);

let _cdp = null;

async function getCDP() {
  if (_cdp) {
    try {
      await _cdp.Runtime.evaluate({ expression: 'undefined' });
      return _cdp;
    } catch {
      _cdp = null;
    }
  }
  _cdp = await CDP({ host: CDP_HOST, port: CDP_PORT });
  _cdp.on('disconnect', () => { _cdp = null; });
  await Promise.all([_cdp.Runtime.enable(), _cdp.Page.enable()]);
  return _cdp;
}

async function evaluate(expr, awaitPromise = false) {
  const client = await getCDP();
  const { result, exceptionDetails } = await client.Runtime.evaluate({
    expression: expr,
    returnByValue: true,
    awaitPromise,
    timeout: 15000,
  });
  if (exceptionDetails) {
    const msg = exceptionDetails.exception?.description
      || exceptionDetails.text
      || 'JavaScript evaluation error';
    throw new Error(msg);
  }
  return result.value;
}

// ── Tool implementations ─────────────────────────────────────────────────────

async function tvHealthCheck() {
  const raw = await evaluate(`JSON.stringify({
    url: location.href,
    title: document.title,
    hasTvWidget: typeof tvWidget !== 'undefined',
    hasTradingView: typeof TradingView !== 'undefined',
    relevantGlobals: Object.keys(window)
      .filter(k => /tv|chart|trading/i.test(k))
      .slice(0, 30),
    chartContainers: Array.from(
      document.querySelectorAll('[class*="chart-container"], [id*="chart"]')
    ).map(el => ({ tag: el.tagName, id: el.id, className: el.className.slice(0, 60) }))
     .slice(0, 5),
  })`);
  return JSON.parse(raw);
}

async function tvGetSymbol() {
  const raw = await evaluate(`JSON.stringify((function () {
    // Method 1: public widget API
    try {
      if (window.tvWidget) {
        return { symbol: tvWidget.activeChart().symbol(), method: 'widget.activeChart' };
      }
    } catch (e) {}

    // Method 2: DOM elements that carry the symbol text
    const selectors = [
      '[class*="pane-legend-title"]',
      '[class*="symbol-description"]',
      '[data-name="legend-series-item"] [class*="title"]',
      '[class*="chart-header"] [class*="title"]',
    ];
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (el?.textContent) {
          return { symbol: el.textContent.trim().split('\\n')[0], method: 'dom:' + sel };
        }
      } catch (e) {}
    }

    // Method 3: URL query param
    const m = location.search.match(/[?&]symbol=([^&]+)/);
    if (m) return { symbol: decodeURIComponent(m[1]), method: 'url' };

    return { symbol: null, method: null };
  })())`);
  return JSON.parse(raw);
}

async function tvSetSymbol(symbol, interval) {
  const sym = JSON.stringify(symbol);
  const itv = interval ? JSON.stringify(interval) : null;

  const script = `JSON.stringify((function () {
    if (!window.tvWidget) return { ok: false, error: 'tvWidget not found' };
    const chart = tvWidget.activeChart();
    chart.setSymbol(${sym}, () => {});
    ${itv ? `chart.setResolution(${itv}, () => {});` : ''}
    return { ok: true, symbol: ${sym}${itv ? `, interval: ${itv}` : ''} };
  })())`;

  const raw = await evaluate(script);
  return JSON.parse(raw);
}

async function tvGetCandles(count) {
  const n = Math.min(count, 500);

  const raw = await evaluate(`JSON.stringify((function (n) {
    try {
      if (!window.tvWidget) return { error: 'tvWidget not found' };
      const chart = tvWidget.activeChart();
      const series = chart.getSeries();

      // Walk down known internal paths for TradingView Charting Library.
      // Minified property names may vary; we try multiple candidates.
      const candidates = [
        () => series._series._data.bars().all(),
        () => series._series.data().bars().all(),
        () => {
          const d = series._series._data;
          const store = d._itemsIndexAndData || d._data;
          return Object.values(store);
        },
      ];

      for (const fn of candidates) {
        let raw;
        try { raw = fn(); } catch (e) { continue; }
        if (!Array.isArray(raw) || raw.length === 0) continue;

        const bars = raw.slice(-n).map(b => {
          const v = b.value;
          if (Array.isArray(v)) {
            return { time: b.time, open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] ?? 0 };
          }
          return {
            time: b.time ?? b.t,
            open:   b.open  ?? b.o,
            high:   b.high  ?? b.h,
            low:    b.low   ?? b.l,
            close:  b.close ?? b.c,
            volume: b.volume ?? b.v ?? 0,
          };
        });
        return { bars, count: bars.length };
      }

      // Fallback diagnostic: return series key names so the caller can refine
      return {
        error: 'Bar data not accessible via internal API — see diagnostics',
        diagnostics: {
          symbol: chart.symbol(),
          resolution: chart.resolution(),
          seriesTopKeys: series ? Object.keys(series).slice(0, 25) : [],
          internalSeriesKeys: (series?._series) ? Object.keys(series._series).slice(0, 25) : [],
        },
      };
    } catch (e) {
      return { error: e.message };
    }
  })(${n}))`);

  return JSON.parse(raw);
}

async function tvScreenshot() {
  const client = await getCDP();
  const { data } = await client.Page.captureScreenshot({
    format: 'png',
    captureBeyondViewport: false,
  });
  return data; // base64-encoded PNG
}

// ── Tool definitions ─────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'tv_health_check',
    description:
      'Connect to TradingView Desktop via CDP on port 9222 and report connection status, ' +
      'available window objects, and chart containers. Use this first to verify the bridge is working.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'tv_get_symbol',
    description: 'Get the symbol currently displayed on the active TradingView chart.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'tv_set_symbol',
    description:
      'Change the symbol (and optionally the interval/resolution) on the active TradingView chart. ' +
      'Symbol format: "EXCHANGE:TICKER", e.g. "NASDAQ:AAPL" or "BINANCE:BTCUSDT".',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Symbol in TradingView format, e.g. "NASDAQ:AAPL" or "BINANCE:BTCUSDT".',
        },
        interval: {
          type: 'string',
          description:
            'Chart resolution: "1","3","5","15","30","60","120","240","D","W","M". Omit to keep current.',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'tv_get_candles',
    description:
      'Retrieve the most recent OHLCV candles from the active TradingView chart via the ' +
      'internal series data model. Returns bars with time (Unix seconds), open, high, low, close, volume.',
    inputSchema: {
      type: 'object',
      properties: {
        count: {
          type: 'number',
          description: 'Number of most-recent candles to retrieve (default 100, max 500).',
        },
      },
      required: [],
    },
  },
  {
    name: 'tv_screenshot',
    description: 'Capture a full PNG screenshot of the TradingView Desktop window.',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
];

// ── MCP Server ───────────────────────────────────────────────────────────────

const server = new Server(
  { name: 'tradingview-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    switch (name) {
      case 'tv_health_check': {
        const info = await tvHealthCheck();
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      }

      case 'tv_get_symbol': {
        const info = await tvGetSymbol();
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      }

      case 'tv_set_symbol': {
        if (!args.symbol) throw new Error('symbol argument is required');
        const info = await tvSetSymbol(args.symbol, args.interval);
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      }

      case 'tv_get_candles': {
        const info = await tvGetCandles(args.count ?? 100);
        return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
      }

      case 'tv_screenshot': {
        const b64 = await tvScreenshot();
        return {
          content: [{ type: 'image', data: b64, mimeType: 'image/png' }],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Error: ${message}` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
