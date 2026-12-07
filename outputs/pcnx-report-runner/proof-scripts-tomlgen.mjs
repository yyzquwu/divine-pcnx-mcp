// Codex config.toml documents for proof-scripts-codex.test.mjs, built from segments so the test knows, independently of the
// code under test, which bytes belong to the divine-pcnx entry and which belong to everything else.
import {fc} from './prop.mjs';

export const PIECES = ['C:\\', 'D:/', '\\\\srv\\share\\', 'dir', 'Program Files', ' ', '-', '_', '.', '\u00e9', '\u4e2d', '\u{1F600}', '#', '"', "'", '[', ']', '{', '}', '=', ',',
  'divine-pcnx', 'DIVINE-PCNX', '\\u0041', '\\n', '$', '`', '%', '"""', "'''", 'mcp.mjs', '\\\\'];
const basic = s => '"' + s.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
const literal = s => `'${s}'`;
export const quote = (s, how) => (how === 'literal' && !s.includes("'")) ? literal(s) : basic(s);
const key = (k, how) => how === 'basic' ? `"${k}"` : how === 'literal' ? `'${k}'` : k;

// spec fields: eol, bom, trail, headerComment, envStyle (none|inline|table|table-before|table-later), pos (only|first|middle|last),
// eofNewline, values {command, mcp, python, state, downloads}, valueQuote, keyQuote, topExtras [], envExtras [[k,v]], argsExtra [],
// internalBlank, tailComment, otherCount.
export function buildDoc(spec) {
  const {eol, trail} = spec;
  const t = trail ? ' \t' : '';
  const L = s => s + t + eol;                       // a line with optional trailing blanks
  const v = spec.values;
  const top = [L('model = "synthetic-model"'), L('# synthetic top comment'), L("approval = 'never' # note")];
  const others = [];
  for (let i = 0; i < Math.max(spec.otherCount, spec.pos === 'middle' || spec.envStyle === 'table-later' ? 2 : 0); i++) {
    const kind = i % 4;
    if (kind === 0) others.push(L(`[profiles.p${i}]`) + L('model = "y"'));
    else if (kind === 1) others.push(L(`[mcp_servers.other${i}]`) + L('command = "uvx"') + L('args = ["x", "--flag"]') + eol + L(`[mcp_servers.other${i}.env]`) + L('TOKEN = "1"'));
    else if (kind === 2) others.push(L('# between tables') + L(`[tui${i}]`) + L('flag = true # c') + L('list = [') + L('  "a", # inner') + L(']'));
    else others.push(L(`[[array${i}.items]]`) + L('name = "a"') + L(`[mcp_servers.other${i}]`) + L("command = 'lit'"));
  }
  // The divine-pcnx main table: header, then command / args / extras / env in a fixed shuffled order.
  const hdr = '[mcp_servers.divine-pcnx]' + (spec.headerComment ? ' # ' + spec.headerComment : '');
  const pairs = [];
  pairs.push(`command = ${quote(v.command, spec.valueQuote)}`);
  pairs.push(`args = [${[v.mcp, ...spec.argsExtra].map(a => quote(a, spec.valueQuote)).join(', ')}]`);
  for (const x of spec.topExtras) pairs.push(x);
  const envPairs = [];
  for (const [k, val] of [['PCNX_PYTHON', v.python], ['PCNX_STATE_DIR', v.state], ['PCNX_DOWNLOADS_DIR', v.downloads]]) if (val) envPairs.push(`${key(k, spec.keyQuote)} = ${quote(val, spec.valueQuote)}`);
  for (const [k, val] of spec.envExtras) envPairs.push(`${k} = ${val}`);
  const inline = spec.envStyle === 'inline';
  if (inline) pairs.push(`env = { ${envPairs.join(', ')} }`);
  const tableStyle = spec.envStyle.startsWith('table');
  const order = spec.order ?? 0;
  for (let i = 0; i < order % Math.max(1, pairs.length); i++) pairs.push(pairs.shift());
  // Entry spans end at the end of the last pair line, as the code's removal does: blank lines inside count as entry.
  const withBlanks = lines => spec.internalBlank && lines.length > 1 ? [lines[0], '', ...lines.slice(1)] : lines;
  const tail = spec.tailComment ? L('# synthetic trailing comment') : '';
  const mainText = withBlanks([hdr, ...pairs]).map(L).join('');
  const envText = tableStyle ? withBlanks(['[mcp_servers.divine-pcnx.env]', ...envPairs]).map(L).join('') : '';
  // Assemble: top keys, tables before, the entry (with its env table placed per style), tables after.
  const n = others.length;
  const beforeTables = spec.pos === 'first' || spec.pos === 'only' ? [] : spec.pos === 'last' ? others.slice(0, n - (spec.envStyle === 'table-later' ? 1 : 0)) : others.slice(0, 1);
  let rest = others.slice(beforeTables.length);
  if (spec.pos === 'only') rest = [];
  const segs = [];                                  // [{kind:'other'|'entry', text}]
  segs.push({kind: 'other', text: top.join('')});
  for (const o of beforeTables) segs.push({kind: 'other', text: eol + o});
  if (spec.pos !== 'first' && spec.pos !== 'only' && !beforeTables.length) segs.push({kind: 'other', text: eol});
  segs.push({kind: 'other', text: eol});
  if (spec.envStyle === 'table-before') { segs.push({kind: 'entry', text: envText}); segs.push({kind: 'other', text: eol}); segs.push({kind: 'entry', text: mainText}); }
  else segs.push({kind: 'entry', text: mainText});
  if (spec.envStyle === 'table') { segs.push({kind: 'other', text: eol}); segs.push({kind: 'entry', text: envText}); }
  if (spec.envStyle === 'table-later') {
    const mid = rest.shift() ?? L('[profiles.between]') + L('model = "z"');
    segs.push({kind: 'other', text: eol + mid + eol});
    segs.push({kind: 'entry', text: envText});
  }
  if (tail) segs.push({kind: 'other', text: tail});
  for (const o of rest) segs.push({kind: 'other', text: eol + o});
  // A file whose last line has no newline: drop the final eol of the last non-empty segment (entry or other).
  const last = [...segs].reverse().find(s => s.text);
  if (!spec.eofNewline && last.text.endsWith(eol)) last.text = last.text.slice(0, -eol.length);
  const text = segs.map(s => s.text).join('');
  const firstEntry = segs.findIndex(s => s.kind === 'entry'), lastEntry = segs.length - 1 - [...segs].reverse().findIndex(s => s.kind === 'entry');
  return {
    text, bom: spec.bom,
    before: segs.slice(0, firstEntry).map(s => s.text).join(''),
    between: segs.slice(firstEntry + 1, lastEntry).filter(s => s.kind === 'other').map(s => s.text).join(''),
    after: segs.slice(lastEntry + 1).map(s => s.text).join(''),
    topExtras: spec.topExtras.map(x => x + t),
    envExtrasCount: spec.envExtras.length,
    style: inline ? 'inline' : tableStyle ? 'table' : 'none'
  };
}

export const arbValue = fc.array(fc.constantFrom(...PIECES), {minLength: 1, maxLength: 6}).map(a => a.join(''));
export const arbValues = fc.record({
  command: arbValue, mcp: arbValue,
  python: fc.oneof(fc.constant(''), arbValue), state: fc.oneof(fc.constant(''), arbValue), downloads: fc.oneof(fc.constant(''), arbValue)
});
export const arbSpec = fc.record({
  eol: fc.constantFrom('\n', '\r\n'), bom: fc.boolean(), trail: fc.boolean(),
  headerComment: fc.constantFrom(null, 'managed', 'divine-pcnx entry', '#'),
  envStyle: fc.constantFrom('none', 'inline', 'table', 'table-before', 'table-later'),
  pos: fc.constantFrom('only', 'first', 'middle', 'last'), eofNewline: fc.boolean(),
  values: arbValues, valueQuote: fc.constantFrom('basic', 'literal'), keyQuote: fc.constantFrom('bare', 'basic', 'literal'),
  topExtras: fc.subarray(['startup_timeout_sec = 30', 'enabled = true', '"tool_timeout_sec" = 60', "note = 'x # y'", 'extra = ["a", 1, \'b\']', 'cwd = """C:\\\\x"""']),
  envExtras: fc.subarray([['EXTRA_FLAG', '"1"'], ['"QUOTED_KEY"', "'lit'"], ['OTHER_PATH', '"C:\\\\x"']]),
  argsExtra: fc.subarray(['--stdio', 'x y']), internalBlank: fc.boolean(), tailComment: fc.boolean(),
  otherCount: fc.integer({min: 0, max: 4}), order: fc.nat(5)
}).map(s => {
  // Literal quoting is chosen only where the value allows it; an empty value is "not set".
  if (s.envStyle === 'none') s.values = {...s.values, python: '', state: '', downloads: ''};
  if (s.envStyle === 'none') s.envExtras = [];
  if (s.envStyle.startsWith('table') && !s.values.python && !s.values.state && !s.values.downloads && !s.envExtras.length) s.values = {...s.values, python: 'C:\\py\\python.exe'};
  return s;
});

// Layout mutations that must be refused. Each takes the accepted document text (LF or CRLF) and returns a variant.
const H = '[mcp_servers.divine-pcnx]';
export const REFUSALS = {
  'quoted header': t => t.replace(H, '[mcp_servers."divine-pcnx"]'),
  'literal header': t => t.replace(H, "[mcp_servers.'divine-pcnx']"),
  'escaped header': t => t.replace(H, '[mcp_servers."\\u0064ivine-pcnx"]'),
  'spaced header': t => t.replace(H, '[ mcp_servers.divine-pcnx ]'),
  'spaced dot header': t => t.replace(H, '[mcp_servers . divine-pcnx]'),
  'array of tables': t => t.replace(H, '[' + H + ']'),
  'duplicate table': (t, eol) => t + eol + H + eol + 'command = "x"' + eol + 'args = ["C:\\\\r\\\\outputs\\\\pcnx-report-runner\\\\mcp.mjs"]' + eol,
  'duplicate key': (t, eol) => t.replace(H + eol, H + eol + 'command = "dup"' + eol),
  'dotted root key': (t, eol) => 'mcp_servers.divine-pcnx.startup = 1' + eol + t,
  'dotted env key': (t, eol) => t.replace(H + eol, H + eol + 'env.PCNX_TOOLSET = "compact"' + eol),
  'quoted dotted env key': (t, eol) => t.replace(H + eol, H + eol + '"env".PCNX_TOOLSET = "compact"' + eol),
  'inline parent': (t, eol) => 'mcp_servers = { divine-pcnx = { command = "x", args = ["y"] } }' + eol,
  'bare mcp_servers table': (t, eol) => t.replace(H, '[mcp_servers]' + eol + 'x = 1' + eol + H),
  'comment mention before': (t, eol) => '# divine-pcnx is managed by hand' + eol + t,
  'comment mention after': (t, eol) => t + eol + '# see divine-pcnx' + eol,
  'comment mention case': (t, eol) => '# Divine-PCNX notes' + eol + t,
  'comment line inside entry': (t, eol) => t.replace(H + eol, H + eol + '# divine-pcnx' + eol),
  'mention in other value': (t, eol) => t + eol + '[profiles.z]' + eol + 'note = "divine-pcnx"' + eol,
  'mention in multiline string': (t, eol) => t + eol + '[profiles.z]' + eol + 'note = """' + eol + '[mcp_servers.divine-pcnx]' + eol + '"""' + eol,
  'escaped key elsewhere': (t, eol) => t + eol + '[profiles.z]' + eol + '"divine\\u002dpcnx" = 1' + eol,
  'escaped inline key': (t, eol) => t + eol + '[profiles.z]' + eol + 'm = { "divine\\u002dpcnx" = 1 }' + eol,
  'profile-scoped server': (t, eol) => t + eol + '[profiles.z.mcp_servers.divine-pcnx]' + eol + 'command = "x"' + eol,
  'sibling server name': (t, eol) => t + eol + '[mcp_servers.divine-pcnx-dev]' + eol + 'command = "x"' + eol,
  'unknown subtable': (t, eol) => t + eol + '[mcp_servers.divine-pcnx.tools]' + eol + 'enabled = true' + eol,
  'env both inline and table': (t, eol) => t.replace(H + eol, H + eol + 'env = { X = "1" }' + eol) + eol + '[mcp_servers.divine-pcnx.env]' + eol + 'Y = "2"' + eol,
  'env not a table': (t, eol) => t.replace(H + eol, H + eol + 'env = "x"' + eol),
  'command not a string': (t, eol) => t.replace(/command = [^\r\n]*/, 'command = 5'),
  'args empty': (t, eol) => t.replace(/args = \[[^\r\n]*\]/, 'args = []'),
  'args first not string': (t, eol) => t.replace(/args = \[/, 'args = [1, '),
  'bare CR line end': (t, eol) => t.replace(H + eol, H + '\r'),
  'unterminated string': (t, eol) => t.replace(/command = "/, 'command = "x' + eol + '"'),
  'other server dotted key': (t, eol) => t + eol + '[mcp_servers.zz]' + eol + 'command = "x"' + eol + 'env.T = "1"' + eol,
  'other server inline env': (t, eol) => t + eol + '[mcp_servers.zz]' + eol + 'command = "x"' + eol + 'env = { T = "1" }' + eol,
  'other server quoted header': (t, eol) => t + eol + '[mcp_servers."zz"]' + eol + 'command = "x"' + eol,
  'other server deep table': (t, eol) => t + eol + '[mcp_servers.zz.extra]' + eol + 'k = 1' + eol,
  'unsupported escape': (t, eol) => t + eol + '[profiles.z]' + eol + 'k = "\\e"' + eol,
  'no main table': (t, eol) => '[mcp_servers.divine-pcnx.env]' + eol + 'PCNX_PYTHON = "C:\\\\py.exe"' + eol
};
