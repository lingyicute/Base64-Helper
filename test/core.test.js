'use strict';
// index.html 是单文件应用，这里按注释标记把其中与 DOM 无关的纯函数切出来，供 Node 直接测试。
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function between(from, to) {
  const a = html.indexOf(from);
  const b = html.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error('无法在 index.html 中定位：' + from + ' … ' + to);
  return html.slice(a, b);
}

const source = [
  'const encoder=new TextEncoder();',
  'const PREVIEW_LIMIT=200000;',
  "const CLIP_NOTE='\\n…（预览已截断，复制与下载将使用完整内容）';",
  between('function fmtBytes', 'const numberFormatter'),
  between('function countChars', 'let snT;'),
  between('function safeFileName', 'const supportStates'),
  between('// 截取前 n 个 UTF-16 单元', 'function setFieldError'),
  between('/* ============ Base64 核心', '/* Large inputs'),
  between('function computeTask', 'const WORKER_THRESHOLD'),
  'return {safeFileName,fmtBytes,sliceSafe,clipPreview,bytesToB64,formatB64,percentToBytes,b64PayloadToBytes,decodeB64,extOf,kindOfMime,sniff,tryUtf8,analyze,computeTask,EXT};',
].join('\n');

const core = new Function(source)();

const test = require('node:test');
const assert = require('node:assert/strict');

const enc = (s) => new TextEncoder().encode(s);
const bytes = (r) => Array.from(r.bytes);

test('fmtBytes 在单位边界进位', () => {
  assert.equal(core.fmtBytes(1023), '1023 B');
  assert.equal(core.fmtBytes(1024), '1.00 KB');
  assert.equal(core.fmtBytes(1048575), '1.00 MB');
  assert.equal(core.fmtBytes(5e12), '4.55 TB');
});

test('编码 / 解码往返，覆盖全部格式选项', () => {
  for (let n = 0; n < 200; n += 7) {
    const data = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    const std = Buffer.from(data).toString('base64');
    assert.equal(core.bytesToB64(data), std);
    for (const o of [{}, { urlsafe: true }, { nopad: true }, { wrap: true }, { urlsafe: true, nopad: true, wrap: true }]) {
      if (!n) continue;
      assert.deepEqual(bytes(core.decodeB64(core.formatB64(std, o))), Array.from(data), JSON.stringify(o));
    }
  }
});

test('文件仅去填充时不用跨线程传输，转换字母表或换行仍走后台', () => {
  const needsWorker = new Function(between('const WORKER_THRESHOLD', 'const latestTasks') +
    between('function needsBackgroundTask', 'function dispatchTask') + 'return needsBackgroundTask;')();
  for (const tail of ['QQ==', 'QUI=', 'QUJD']) {
    const input = 'A'.repeat(256 * 1024) + tail;
    const request = { type: 'format', input, opts: { nopad: true } };
    assert.equal(needsWorker(request), false);
    assert.equal(core.computeTask(request).out, input.replace(/=+$/, ''));
    assert.equal(needsWorker({ ...request, opts: { nopad: true, wrap: true } }), true);
    assert.equal(needsWorker({ ...request, opts: { nopad: true, urlsafe: true } }), true);
  }
});

test('76 列换行不会在末尾留下空行', () => {
  assert.deepEqual(core.formatB64('A'.repeat(152), { wrap: true }).split('\n').map((l) => l.length), [76, 76]);
  assert.deepEqual(core.formatB64('A'.repeat(153), { wrap: true }).split('\n').map((l) => l.length), [76, 76, 1]);
});

test('76 列换行跨批次时不重行、不漏行', () => {
  for (const n of [1024 * 76 - 1, 1024 * 76, 1024 * 76 + 1, 2048 * 76]) {
    const raw = 'AB+/C'.repeat(Math.ceil(n / 5)).slice(0, n);
    const expected = raw.replaceAll('+', '-').replaceAll('/', '_').match(/.{1,76}/g).join('\n');
    assert.equal(core.formatB64(raw, { wrap: true, urlsafe: true }), expected);
  }
});

test('标准和宽松解码路径对填充与混合字母表的处理一致', () => {
  for (const s of ['QQ', 'QQ=', 'QQ==', 'Q Q=', 'QQ%3D%3D']) {
    assert.deepEqual(core.b64PayloadToBytes(s), enc('A'));
  }
  assert.deepEqual(core.b64PayloadToBytes('+/+/'), core.b64PayloadToBytes('-/+_'));
  for (const s of ['A===', 'AA=A', 'AAAAAA=*', 'AA*=']) {
    assert.throws(() => core.b64PayloadToBytes(s), /填充符|不是合法/);
  }
});

test('非法 Base64 给出明确错误', () => {
  assert.throws(() => core.decodeB64('QU*D'), /第 3 个字符/);
  assert.throws(() => core.decodeB64('Q'), /长度无效/);
  assert.throws(() => core.decodeB64('QQ==QQ=='), /填充符/);
  assert.throws(() => core.decodeB64('=='), /只有填充符/);
});

test('Data URI：base64、百分号编码与缺失标记', () => {
  assert.deepEqual(core.decodeB64('data:image/png;base64,QUJD'), { bytes: enc('ABC'), mime: 'image/png' });
  assert.deepEqual(bytes(core.decodeB64('data:text/plain,hello%20w+x')), Array.from(enc('hello w+x')));
  assert.deepEqual(bytes(core.decodeB64('data:text/plain;charset=utf-8,%E4%BD%A0')), Array.from(enc('你')));
  assert.deepEqual(bytes(core.decodeB64('data:image/png,%89PNG')), [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(bytes(core.decodeB64('data:image/png,QUJD')), Array.from(enc('ABC')));
});

test('Data URI：未标记的百分号载荷和 PEM 文本不再被二次解码', () => {
  const prefix = 'data:application/octet-stream';
  assert.deepEqual(core.decodeB64(prefix + ',%41%42%43%44').bytes, enc('ABCD'));
  assert.deepEqual(core.decodeB64(prefix + ';base64,QUJD%2Fw%3D%3D').bytes, Uint8Array.of(65, 66, 67, 255));
  const pem = '-----BEGIN X-----QUJD-----END X-----';
  assert.deepEqual(core.decodeB64('data:text/plain,' + pem), { bytes: enc(pem), mime: 'text/plain' });
});

test('百分号解码保留原始 UTF-8、加号和不完整的转义，只解码一次', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(core.percentToBytes(Array.from(all, b => '%' + b.toString(16).padStart(2, '0')).join('')), all);
  assert.deepEqual(core.percentToBytes('😀+%E4%BD%A0%2541%g0%0G%a'), enc('😀+你%41%g0%0G%a'));
  assert.deepEqual(core.percentToBytes('%%41%'), enc('%A%'));
});

test('Data URI：省略媒体类型和分号时，base64 后仍可带参数', () => {
  assert.deepEqual(core.decodeB64('data:BASE64;charset=utf-8,QUJD'), { bytes: enc('ABC'), mime: null });
  assert.deepEqual(core.decodeB64('data:;name=base64,QUJD').bytes, enc('QUJD'));
});

test('Data URI：畸形媒体类型被忽略', () => {
  const r = core.decodeB64('data:base64,QUJD');
  assert.equal(r.mime, null);
  assert.deepEqual(bytes(r), Array.from(enc('ABC')));
  assert.equal(core.decodeB64('data:foo,bar').mime, null);
});

test('PEM 封装只解码正文', () => {
  const pem = '-----BEGIN CERTIFICATE-----\nQUJD\nREVG\n-----END CERTIFICATE-----\n';
  assert.deepEqual(bytes(core.decodeB64(pem)), Array.from(enc('ABCDEF')));
  const withHeaders = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AB\n\nQUJD\n-----END RSA PRIVATE KEY-----';
  assert.deepEqual(bytes(core.decodeB64(withHeaders)), Array.from(enc('ABC')));
  assert.throws(() => core.decodeB64('-----BEGIN A-----\nQUJD'), /PEM/);
  assert.throws(() => core.decodeB64(pem + pem), /多个 PEM/);
});

test('extOf：已知映射、结构化后缀与未知类型', () => {
  assert.equal(core.extOf('image/png'), 'png');
  assert.equal(core.extOf('application/ld+json'), 'json');
  assert.equal(core.extOf('constructor'), 'bin');
  assert.equal(core.extOf('application/vnd.android.package-archive'), 'apk');
  assert.equal(core.extOf('application/vnd.something-else'), 'bin');
  assert.equal(core.extOf('application/x-www-form-urlencoded'), 'bin');
  assert.equal(core.extOf('text/x-unknown-thing'), 'txt');
});

test('普通文本中的文件签名不会阻止文本解码', () => {
  for (const text of ['OggS is a marker', 'fLaC song', 'Rar! hello', 'SQLite format 3 text',
    'wOFF font', 'wOF2 font', 'x'.repeat(257) + 'ustar test']) {
    const { info } = core.computeTask({ type: 'decode', input: core.bytesToB64(enc(text)) });
    assert.equal(info.text, text);
    assert.equal(info.mime, 'text/plain');
  }
});

test('识别容器、数据库和字体的二进制头部', () => {
  for (const [head, ext] of [
    ['OggS\0', 'ogg'], ['fLaC\0\0\0\x22', 'flac'], ['fLaC\x80\0\0\x22', 'flac'],
    ['Rar!\x1a\x07\0', 'rar'], ['Rar!\x1a\x07\x01\0', 'rar'], ['SQLite format 3\0', 'sqlite'],
    ['wOFF\0\x01\0\0\0\0\0\x40\0\x01\0\0', 'woff'], ['wOF2OTTO\0\0\0\x40\0\x01\0\0', 'woff2'],
    ['\0'.repeat(257) + 'ustar\x0000', 'tar'], ['\0'.repeat(257) + 'ustar  \0', 'tar'],
  ]) {
    assert.equal(core.sniff(Buffer.from(head, 'latin1')).ext, ext);
  }
});

test('自闭合的 SVG 根元素也能识别，且保留文本', () => {
  for (const text of ['<svg/>', '<?xml version="1.0"?>\n<svg/>']) {
    const info = core.analyze(enc(text), null);
    assert.equal(info.ext, 'svg');
    assert.equal(info.text, text);
  }
  assert.equal(core.analyze(enc('<svg-icon/>'), null).mime, 'text/plain');
});

test('sniff 按文件头识别类型', () => {
  const mime = (b) => core.analyze(Uint8Array.from(b), null).mime;
  assert.equal(mime([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png');
  assert.equal(mime([0x7f, 0x45, 0x4c, 0x46, 2, 1]), 'application/x-elf');
  assert.equal(mime([0, 1, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0]), 'font/ttf');
  assert.equal(core.analyze(enc('<svg xmlns="x"/>'), null).mime, 'image/svg+xml');
  // UTF-16LE BOM 不应被当成 MP3
  assert.equal(core.analyze(Uint8Array.of(0xff, 0xfe, 0x41, 0), null).mime, 'text/plain');
  // 以 MZ / OTTO 开头的普通文本仍是文本
  assert.equal(core.analyze(enc('MZ' + 'x'.repeat(100)), null).mime, 'text/plain');
  assert.equal(core.analyze(enc('OTTO is a name!!'), null).mime, 'text/plain');
  const pe = new Uint8Array(128);
  pe.set([0x4d, 0x5a]);
  pe[60] = 64;
  pe.set([0x50, 0x45, 0, 0], 64);
  assert.equal(core.analyze(pe, null).ext, 'exe');
});

test('analyze：JSON、提示类型与二进制回退', () => {
  assert.equal(core.analyze(enc('{"a":1}'), null).mime, 'application/json');
  assert.equal(core.analyze(enc('abc'), 'text/html').mime, 'text/html');
  const bin = core.analyze(Uint8Array.of(1, 2, 3, 200), null);
  assert.equal(bin.mime, 'application/octet-stream');
  assert.equal(bin.text, null);
});

test('截断预览不会切开代理对', () => {
  assert.equal(core.sliceSafe('😀😀', 1), '');
  assert.equal(core.sliceSafe('😀😀', 2), '😀');
  const clipped = core.clipPreview('😀'.repeat(100001));
  assert.ok(!/[\ud800-\udbff]\n/.test(clipped));
});

test('长文本末尾的相邻代理对与孤立代理项按码点计数', () => {
  const input = 'a'.repeat(100000) + '\ud800😀🚀\udc00\ud800';
  assert.equal(core.computeTask({ type: 'encode', input, opts: {} }).inputChars, 100005);
});

test('字符计数按码点处理中文、代理对和孤立代理项', () => {
  for (const input of ['ABC', '中文', 'A😀你', '\ud800X\udfff', '\ud800😀']) {
    assert.equal(core.computeTask({ type: 'encode', input, opts: {} }).inputChars, Array.from(input).length);
  }
  const result = core.computeTask({ type: 'decode', input: '8J+YgA==', counts: true });
  assert.equal(result.inputChars, 8);
  assert.equal(result.outputChars, 1);
});

test('computeTask：空白输入在 skipEmpty 下视为空', () => {
  assert.deepEqual(core.computeTask({ type: 'decode', input: '  \n', skipEmpty: true }), { empty: true });
  const r = core.computeTask({ type: 'encode', input: '你好', opts: {}, counts: true });
  assert.equal(r.out, '5L2g5aW9');
  assert.equal(r.byteLength, 6);
  assert.equal(r.inputChars, 2);
});

test('PEM：块前后可带说明文字，PGP 装甲的 CRC 行被忽略，标签不一致时报错', () => {
  const body = '-----BEGIN CERTIFICATE-----\nQUJD\nREVG\n-----END CERTIFICATE-----';
  assert.deepEqual(bytes(core.decodeB64('Bag Attributes\n  friendlyName: x\n' + body + '\nsome trailing note')), Array.from(enc('ABCDEF')));
  const pgp = '-----BEGIN PGP MESSAGE-----\nVersion: x\n\nQUJD\n=abcd\n-----END PGP MESSAGE-----';
  for (const eol of ['\n', '\r', '\r\n']) {
    assert.deepEqual(core.decodeB64(pgp.replaceAll('\n', eol)).bytes, enc('ABC'));
  }
  assert.throws(() => core.decodeB64('-----BEGIN A-----\nQUJD\n-----END B-----'), /标签不一致/);
});

test('解码：去掉外层引号，base64 标记可位于任意参数位置', () => {
  assert.deepEqual(bytes(core.decodeB64('"QUJD"')), Array.from(enc('ABC')));
  assert.deepEqual(bytes(core.decodeB64("'data:text/plain;base64,QUJD'")), Array.from(enc('ABC')));
  assert.deepEqual(bytes(core.decodeB64('data:text/plain;base64;charset=utf-8,QUJD')), Array.from(enc('ABC')));
  assert.deepEqual(bytes(core.decodeB64('data:text/plain;charset=utf-8,"x"')), Array.from(enc('"x"')));
});

test('analyze：容器格式沿用声明的类型，文本类沿用声明的扩展名', () => {
  const zip = Uint8Array.of(0x50, 0x4b, 3, 4, 0, 0, 0, 0);
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  assert.equal(core.analyze(zip, docx).ext, 'docx');
  assert.equal(core.analyze(zip, 'APPLICATION/EPUB+ZIP').ext, 'epub');
  // 无关的声明类型不能覆盖文件头
  assert.equal(core.analyze(zip, 'image/png').mime, 'application/zip');
  const ftyp = Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
  assert.equal(core.analyze(ftyp, null).mime, 'video/mp4');
  const m4a = core.analyze(ftyp, 'audio/mp4');
  assert.deepEqual([m4a.mime, m4a.ext, m4a.kind], ['audio/mp4', 'm4a', 'audio']);
  assert.equal(core.analyze(enc('{\\rtf1 hi}'), 'application/rtf').ext, 'rtf');
  assert.equal(core.analyze(enc('{"a":1}'), 'application/ld+json').ext, 'json');
  assert.equal(core.analyze(enc('hello'), 'application/pdf').mime, 'text/plain');
});

test('extOf：OpenDocument 与 jar', () => {
  assert.equal(core.extOf('application/vnd.oasis.opendocument.text'), 'odt');
  assert.equal(core.extOf('application/java-archive'), 'jar');
  assert.equal(core.analyze(Uint8Array.of(0x50, 0x4b, 3, 4, 0, 0, 0, 0), 'application/vnd.oasis.opendocument.spreadsheet').ext, 'ods');
});

test('safeFileName：非法字符、结尾点与 Windows 设备名', () => {
  assert.equal(core.safeFileName(' a/b\\c:d?.png ', 'x'), 'a_b_c_d_.png');
  assert.equal(core.safeFileName('report.', 'x'), 'report');
  assert.equal(core.safeFileName('..  ', 'decoded.bin'), 'decoded.bin');
  assert.equal(core.safeFileName('NUL.txt', 'x'), '_NUL.txt');
  assert.equal(core.safeFileName('com1', 'x'), '_com1');
  assert.equal(core.safeFileName('console.log', 'x'), 'console.log');
});

test('Worker 源码只依赖 helpers 列表中的函数（在隔离上下文中实际运行）', () => {
  const vm = require('node:vm');
  const names = /const helpers=\[([^\]]+)\]/.exec(html)[1].split(',').map((s) => s.trim());
  const fns = new Function(source.replace(/return \{[^}]*\};$/, '') + '\nreturn {' + names.join(',') + '};')();
  const handler = between('self.onmessage=function', 'self.postMessage({ready:true});');
  const code = '"use strict";\nconst encoder=new TextEncoder();\nconst EXT=' + JSON.stringify(core.EXT) + ';\n'
    + names.map((n) => fns[n].toString()).join('\n') + '\n' + handler;
  const posted = [];
  const self = { postMessage: (m) => posted.push(m) };
  vm.runInNewContext(code, { self, TextEncoder, TextDecoder, btoa, atob });
  const run = (request) => { self.onmessage({ data: { id: posted.length + 1, request } }); return posted[posted.length - 1]; };

  assert.equal(run({ type: 'encode', input: '你好', opts: { urlsafe: true, nopad: true }, counts: true }).result.out, '5L2g5aW9');
  const d = run({ type: 'decode', input: 'data:image/png;base64,iVBORw0KGgo=', counts: true });
  assert.equal(d.result.info.mime, 'image/png');
  assert.equal(run({ type: 'format', input: 'QUJD', opts: { datauri: true }, mime: 'text/plain' }).result.out, 'data:text/plain;base64,QUJD');
  assert.equal(run({ type: 'decode', input: 'data:,%E4%BD%A0' }).result.info.text, '你');
  const text = 'a'.repeat(1999) + '😀' + '后'.repeat(100000);
  const input = Buffer.from(text).toString('base64');
  const file = run({ type: 'decode', input, filePreview: true }).result;
  assert.equal(file.info.text, 'a'.repeat(1999) + '\n…');
  assert.equal(Buffer.from(file.bytes).toString(), text);
  assert.equal(run({ type: 'decode', input, counts: true }).result.info.text, text);
  const bad = run({ type: 'decode', input: 'QU*D', counts: true });
  assert.match(bad.error, /第 3 个字符/);
  assert.equal(bad.inputChars, 4);
});

test('PEM：标签可含连字符，折叠的头部续行不进入正文', () => {
  const pe = '-----BEGIN PRIVACY-ENHANCED MESSAGE-----\nQUJD\n-----END PRIVACY-ENHANCED MESSAGE-----';
  assert.deepEqual(bytes(core.decodeB64(pe)), Array.from(enc('ABC')));
  assert.throws(() => core.decodeB64(pe + '\n' + pe), /多个 PEM/);
  const folded = '-----BEGIN RSA PRIVATE KEY-----\r\nProc-Type: 4,ENCRYPTED\r\nDEK-Info: AES-128-CBC,\r\n 0123456789ABCDEF\r\n\r\nQUJD\r\n-----END RSA PRIVATE KEY-----';
  assert.deepEqual(bytes(core.decodeB64(folded)), Array.from(enc('ABC')));
  assert.deepEqual(bytes(core.decodeB64('-----BEGIN X-----QUJD-----END X-----')), Array.from(enc('ABC')));
});

test('解码：还原 JSON 转义，剥离 CSS url() 与裸 base64, 前缀', () => {
  const abcdef = Array.from(enc('ABCDEF'));
  assert.deepEqual(bytes(core.decodeB64('"QUJD\\nREVG"')), abcdef);
  const slash = Buffer.from([0xfb, 0xff, 0xbf]).toString('base64'); // "+/+/"
  assert.equal(slash, '+/+/');
  assert.deepEqual(bytes(core.decodeB64('"+\\/+\\/"')), [0xfb, 0xff, 0xbf]);
  assert.deepEqual(bytes(core.decodeB64('"QUJD\nREVG"')), abcdef);
  assert.deepEqual(core.decodeB64('url("data:text/plain;base64,QUJD")'), { bytes: enc('ABC'), mime: 'text/plain' });
  assert.deepEqual(core.decodeB64("url( 'data:text/plain;base64,QUJD' )"), { bytes: enc('ABC'), mime: 'text/plain' });
  assert.deepEqual(bytes(core.decodeB64('url(QUJD)')), Array.from(enc('ABC')));
  assert.deepEqual(bytes(core.decodeB64('base64,QUJD')), Array.from(enc('ABC')));
  // 无法按 JSON 解析的反斜杠仍然给出明确错误
  assert.throws(() => core.decodeB64('"QU\\xJD"'), /不是合法的 Base64 字符/);
});

test('safeFileName：设备名变体与超长文件名', () => {
  assert.equal(core.safeFileName('CON .txt', 'x'), '_CON .txt');
  assert.equal(core.safeFileName('com\u00b9.log', 'x'), '_com\u00b9.log');
  assert.equal(core.safeFileName('console.txt', 'x'), 'console.txt');
  assert.equal(core.safeFileName('a/b\\c:d', 'x'), 'a_b_c_d');
  assert.equal(core.safeFileName(' .. ', 'fallback'), 'fallback');
  const long = core.safeFileName('文'.repeat(300) + '.png', 'x');
  assert.ok(long.endsWith('.png'));
  assert.ok(Buffer.byteLength(long) <= 200);
  assert.equal(core.safeFileName('a'.repeat(300), 'x').length, 200);
  assert.equal(core.safeFileName('ok.txt', 'x'), 'ok.txt');
});

test('下载文件名的设备名前缀计入 200 字节', () => {
  const reserved = core.safeFileName('CON.' + 'a'.repeat(220) + '.png.', 'x');
  assert.ok(reserved.startsWith('_CON.') && reserved.endsWith('.png'));
  assert.equal(Buffer.byteLength(reserved), 200);
  assert.equal(core.safeFileName('NUL' + ' '.repeat(200) + 'a.txt', 'x'), '_NUL.txt');
});

test('编码下载保留原扩展名并为 .base64.txt 预留空间', () => {
  const encoded = core.safeFileName('😀'.repeat(80) + '.png', 'file', '.base64.txt');
  assert.ok(encoded.endsWith('.png.base64.txt'));
  assert.ok(Buffer.byteLength(encoded) <= 200);
  assert.equal(core.safeFileName('a:b.png', 'file', '.base64.txt'), 'a_b.png.base64.txt');
});

test('sniff：区分 Matroska 与 WebM，识别 3GPP；无声明类型的 HTML / XML', () => {
  const ebml = (doc) => Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88, ...Buffer.from(doc)]);
  assert.deepEqual([core.analyze(ebml('matroska'), null).mime, core.analyze(ebml('matroska'), null).ext], ['video/x-matroska', 'mkv']);
  assert.equal(core.analyze(ebml('webm'), null).mime, 'video/webm');
  const ftyp = (brand) => Uint8Array.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, ...Buffer.from(brand), 0, 0, 0, 0]);
  assert.equal(core.analyze(ftyp('3gp4'), null).ext, '3gp');
  assert.equal(core.analyze(ftyp('3g2a'), null).ext, '3g2');
  assert.equal(core.analyze(ftyp('mp42'), null).ext, 'mp4');
  assert.deepEqual([core.analyze(enc('<!DOCTYPE html>\n<p>x'), null).mime, core.analyze(enc(' <HTML lang=en>'), null).ext], ['text/html', 'html']);
  assert.equal(core.analyze(enc('<?xml version="1.0"?><a/>'), null).ext, 'xml');
  assert.equal(core.analyze(enc('<htmlish>'), null).mime, 'text/plain');
  assert.equal(core.analyze(enc('\u001b[31mred\u001b[0m'), null).mime, 'text/plain');
  assert.equal(core.analyze(Uint8Array.of(0, 1, 2), null).mime, 'application/octet-stream');
});

test('交换使用实际解码结果，包括空文本，但不交换二进制', () => {
  const bind = new Function('$', 'textState', 'textIn', 'setTextMode', 'toast',
    between("$('#btnSwap').addEventListener", 'outField.addEventListener'));
  for (const input of ['data:text/plain,', 'QUJD', '/w==']) {
    const result = core.computeTask({ type: 'decode', input });
    const state = { ...result, mode: 'decode', out: result.info.text || '' };
    const field = { value: input };
    bind(() => ({ addEventListener: (_, click) => click() }), state, field, mode => { state.mode = mode; }, () => {});
    assert.equal(field.value, result.info.text ?? input);
    assert.equal(state.mode, result.info.text === null ? 'decode' : 'encode');
  }
});

test('页面不引用任何外部资源（只有页脚的链接可以指向外部）', () => {
  assert.match(html, /connect-src 'none'/);
  const refs = html.match(/\s(?:src|href|action|poster|srcset)=["']?(?:https?:)?\/\/[^"'\s>]+/gi) || [];
  assert.deepEqual(refs.filter((r) => !/^\s+href=/.test(r)), []);
  assert.ok(!/<link[^>]+rel=["']?stylesheet/i.test(html));
  assert.ok(!/<script[^>]+\ssrc=/i.test(html));
  assert.ok(!/@import|url\(\s*["']?https?:/i.test(html));
});
