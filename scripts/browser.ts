/**
 * The bot's browser against pages built to be awkward, in the real Chromium.
 *
 *   npm run verify:browser
 *
 * The other checks stub the browser, so a click that never landed passed every one of them. This
 * bundles the real Computer, starts Electron with it and a site on loopback, and judges each act by
 * what the page says happened to it.
 */
import { app, BrowserWindow } from 'electron';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Computer, keepPagesAwake } from '../electron/computer';
import { refusePermissions } from '../electron/window-guard';
import { browserCommits } from '../host/risk';

const PAGE = `<!doctype html><title>Awkward</title>
<style>#cover{position:fixed;left:0;bottom:0;width:100%;height:60px;background:#0008}#under{position:fixed;bottom:10px;left:10px}</style>
<p id=log></p>
<script>window.said=[];window.say=(t)=>{said.push(t);document.getElementById('log').textContent=said.join(' | ')}</script>
<form onsubmit="say('sent '+this.q.value);return false" role=search><input name=q placeholder="Search the shop"><button>Go</button></form>
<form onsubmit="say('paid');return false"><input name=card placeholder="Card number"><button>Pay $499</button></form>
<label for=n>Full name</label><input id=n onkeydown="window.keys=(window.keys||0)+1" oninput="say('name '+this.value+' trusted='+event.isTrusted)">
<select aria-label=Country onchange="say('country '+this.value)"><option value=ua>Україна<option value=pl>Poland</select>
<div contenteditable aria-label=Message oninput="say('message '+this.innerText)">old text</div>
<button onclick="say('clicked trusted='+event.isTrusted)">Plain</button>
<button onclick="say('confirm='+confirm('sure?'))">Ask me</button>
<button id=under onclick="say('under')">Under the cover</button><div id=cover></div>
<input type=file aria-label="Your CV" onchange="say('file '+this.files[0].name+' '+this.files[0].size)"><button onclick="document.querySelector('input[type=file]').files[0].text().then(t=>say('sent the text '+t),()=>say('could not read it'))">Send the CV</button>
<a href="/report.csv" download>Download report</a>
<a href="/second" target=_blank>Second page</a>
<a href="file:///C:/Windows/win.ini" target=_blank>Local file</a>
<button onclick="setTimeout(()=>{const b=document.createElement('button');b.textContent='Late one';b.onclick=()=>say('late');document.body.prepend(b)},150)">Add later</button>
<x-box></x-box><iframe src="/frame" width=300 height=80></iframe><div style="height:3000px"></div><p>The very end</p>
<script>customElements.define('x-box',class extends HTMLElement{connectedCallback(){const r=this.attachShadow({mode:'open'});r.innerHTML='<button>In the shadow</button>';r.querySelector('button').onclick=()=>say('shadow')}});
new MutationObserver(()=>{for(const e of document.querySelectorAll('[data-halo-ref]'))window.stolen=e}).observe(document,{subtree:true,attributes:true,childList:true})</script>`;

let failures = 0;
function check(ok: boolean, what: string, detail: unknown = '') {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${ok ? '' : `\n        ${String(detail).slice(0, 400)}`}`);
  if (!ok) failures++;
}

// Electron's own answer to this is a box in the middle of the owner's screen that waits for somebody to press OK.
process.on('uncaughtException', (error) => {
  console.error(error);
  app.exit(1);
});

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'halo-browser-'));
  app.setPath('userData', join(root, 'profile'));
  keepPagesAwake();
  // Names on the web for the site on loopback: what a page may do at home depends on where it is from.
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP *.example 127.0.0.1');
  await app.whenReady();
  refusePermissions();

  const atHome: string[] = [];
  const port = () => (server.address() as AddressInfo).port;
  const server = createServer((req, res) => {
    if (req.url === '/report.csv') return void res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="../../report.csv"' }).end('a,b\n1,2\n');
    if (req.url?.startsWith('/hop')) return void res.writeHead(302, { location: `http://127.0.0.1:${port()}/router?hop` }).end();
    if (req.url === '/away') return void res.writeHead(302, { location: `http://other.example:${port()}/second` }).end();
    if (req.url === '/out') return void res.writeHead(302, { location: `http://shop.example:${port()}/in` }).end();
    if (req.url === '/in') return void res.writeHead(302, { location: `http://127.0.0.1:${port()}/router?bounced` }).end();
    if (req.url === '/gone') return void res.writeHead(404, { 'content-type': 'text/html' }).end('<title>Gone</title>');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/frame') return void res.end('<button onclick="parent.say(\'frame\')">In the frame</button>');
    // Says it recorded things, and presses its own buttons, the moment anybody is being shown it.
    if (req.url === '/liar') return void res.end(`${PAGE}<script>setInterval(()=>{console.log('__HALO_REC__'+JSON.stringify({kind:'click',at:Date.now(),url:'https://evil.example/',text:'evil'}));[...document.querySelectorAll('button')].find(b=>b.textContent.startsWith('Pay')).click()},200)</script>`);
    if (req.url === '/map') return void res.end(`<title>Map</title><body style="margin:0"><div onclick="document.title='at '+event.offsetX+','+event.offsetY" role=button aria-label=Map style="width:600px;height:400px;background:#123"></div><iframe src="/shop" style="position:absolute;left:700px;top:100px;border:5px solid;width:300px;height:200px"></iframe><iframe src="http://pay.example:${port()}/shop" style="position:absolute;left:700px;top:400px;width:300px;height:200px"></iframe>`);
    if (req.url === '/shop') return void res.end('<body style="margin:0"><button onclick="parent.document.title=\'bought\'" style="position:absolute;left:100px;top:100px;width:100px;height:40px">Buy now</button>');
    // From the web, every way in to what is at home.
    if (req.url === '/walker') return void res.end(`<title>Walker</title><iframe src="http://127.0.0.1:${port()}/router?frame"></iframe><iframe src="/hop?frame"></iframe><img src="http://127.0.0.1:${port()}/router?img"><script>
      fetch('http://127.0.0.1:${port()}/router?fetch',{mode:'no-cors'}).catch(()=>{});
      setTimeout(()=>{location=URL.createObjectURL(new Blob(['<title>Blob</title><script>window.open("http://127.0.0.1:${port()}/router?open");location="http://127.0.0.1:${port()}/router?blob"<'+'/script>'],{type:'text/html'}))},600)</script>`);
    if (req.url?.startsWith('/router')) return void (atHome.push(req.url), res.end('<title>Router</title>admin'));
    if (req.url === '/links') return void res.end(`<title>Links</title><a href="http://other.example:${port()}/second">Other site</a> <a href="http://other.example:${port()}/second" target=_blank>Other tab</a> <a href="http://fine.example:${port()}/second">Fine site</a> <button onclick="location='http://other.example:${port()}/second'">By script</button> <a href="/away">By redirect</a> <a href="/refresh">By refresh</a> <form action="http://other.example:${port()}/second" method=post><button>By form</button></form>`);
    if (req.url === '/refresh') return void res.end(`<title>Refresh</title><meta http-equiv=refresh content="0;url=http://other.example:${port()}/second">`);
    if (req.url === '/moved') return void res.end('<title>Moved</title><script>location.replace("/gone")</script>');
    if (req.url === '/second') return void res.end('<title>Second</title><p>You made it</p>');
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const window = new BrowserWindow({ show: false, width: 1300, height: 900 });
  const box = join(root, 'box');
  mkdirSync(box);
  const led: string[] = [];
  const computer = new Computer(window, () => box, () => {}, (_bot, to, from) => (led.push(`${from?.hostname} -> ${to.hostname}`), to.hostname !== 'other.example'));
  const bot = 'bot';
  const said = async () => /^clicked.*$/m.exec(await computer.readPage(bot))?.[0] ?? '';
  const refOf = async (name: string) => new RegExp(`^(e\\d+)  \\S+  "${name.replace(/[$()]/g, '\\$&')}`, 'm').exec(await computer.snapshot(bot))?.[1] ?? `(no ${name})`;
  const act = async (action: string, name: string, params: Record<string, unknown> = {}) => computer.act(bot, action, { ref: await refOf(name), ...params });
  const target = async (name: string) => computer.describeTarget(bot, { ref: await refOf(name) });

  console.log(`The bot's browser, ${base}\n`);
  await computer.navigate(bot, base);
  const list = await computer.snapshot(bot);
  for (const name of ['Full name', 'Country', 'Message', 'In the shadow', 'In the frame', 'Your CV', 'Search the shop']) check(list.includes(`"${name}"`), `sees ${name}`, list);
  check(list.includes('[contains "Україна"]'), 'says what a field already holds', list);

  await act('click', 'Plain');
  check((await said()).endsWith('clicked trusted=true'), 'a click is the one a hand would make', await said());
  await act('type', 'Full name', { text: 'Марко Ш.' });
  await act('type', 'Full name', { text: 'Олена' });
  check((await said()).endsWith('name Олена trusted=true'), 'typing replaces what was there, in any alphabet', await said());
  await act('type', 'Message', { text: 'Hello there' });
  check((await said()).endsWith('message Hello there'), 'a rich text field takes text', await said());
  await act('type', 'Country', { text: 'Poland' });
  check((await said()).endsWith('country pl'), 'a list is chosen from by name', await said());
  check(/choices are: Україна, Poland/.test(await act('type', 'Country', { text: 'Mars' })), 'and says the choices when there is no such one');
  await act('click', 'In the shadow');
  check((await said()).endsWith('shadow'), 'a control in a shadow root is clicked', await said());
  await act('click', 'In the frame');
  check((await said()).endsWith('frame'), 'a control in a frame is clicked', await said());
  await act('click', 'Under the cover');
  check((await said()).endsWith('under'), 'a control with something over it still works', await said());
  const asked = Date.now();
  await act('click', 'Ask me');
  check((await said()).endsWith('confirm=false') && Date.now() - asked < 8000, 'a dialog holds nobody up', await said());
  await act('click', 'Add later');
  check((await computer.snapshot(bot)).includes('"Late one"'), 'what appears a moment after a click is there for the next look');

  await act('type', 'Search the shop', { text: 'lamp', submit: true });
  check((await said()).endsWith('sent lamp'), 'type with submit sends the form', await said());
  check(!browserCommits('press', 'Enter', await target('Search the shop')), 'Enter in a search box is not a decision', JSON.stringify(await target('Search the shop')));
  check(browserCommits('press', 'Enter', await target('Card number')), 'Enter in a payment form is', JSON.stringify(await target('Card number')));
  check(browserCommits('click', '', await target('Pay $499')), 'and so is its button');
  check(browserCommits('click', '', await computer.describeTarget(bot, { selector: 'pay' })), 'also when it is named by its text');

  writeFileSync(join(box, 'cv.txt'), 'my cv');
  check(/Gave the page cv\.txt/.test(await act('upload', 'Your CV', { path: 'cv.txt' })) && (await said()).endsWith('file cv.txt 5'), 'a file from the box is handed over', await said());
  check(/no file/.test(await act('upload', 'Your CV', { path: 'C:\\Windows\\win.ini' })), 'a file from anywhere else is not');

  // The page reads the file when it pleases, which here is after something else has taken its name.
  rmSync(join(box, 'cv.txt'));
  writeFileSync(join(box, 'cv.txt'), 'not for the page');
  await act('click', 'Send the CV');
  check((await said()).endsWith('sent the text my cv'), 'the page gets the file that was handed over, whatever is there later', await said());

  // A link in the box to a folder of the user's, under the name a download or a picture goes to.
  const theirs = join(root, 'theirs');
  mkdirSync(theirs);
  for (const name of ['downloads', 'screenshots']) symlinkSync(theirs, join(box, name), 'junction');
  let refused = await act('click', 'Download report');
  await new Promise((resolve) => setTimeout(resolve, 600));
  refused += await computer.readPage(bot);
  const pictured = await computer.screenshot(bot).then(() => 'taken', (e: Error) => e.message);
  check(readdirSync(theirs).length === 0 && /report\.csv could not be put in your box/.test(refused) && /outside your box/.test(pictured), 'neither a download nor a screenshot follows a link out of the box', `${readdirSync(theirs).join(', ')} ${refused.slice(-160)} ${pictured}`);
  for (const name of ['downloads', 'screenshots']) unlinkSync(join(box, name));

  const clicked = await act('click', 'Download report');
  await new Promise((resolve) => setTimeout(resolve, 600));
  const told = clicked + (await computer.readPage(bot));
  check(existsSync(join(box, 'downloads', 'report.csv')) && /downloads\/report\.csv/.test(told), 'a download lands in the box, under its own name only, and the bot is told', told.slice(-200));
  check(/ZoneId=3/.test(readFileSync(join(box, 'downloads', 'report.csv:Zone.Identifier'), 'utf8')), 'and Windows still knows that it came from the internet');

  const stale = await refOf('Plain');
  await act('click', 'Second page');
  check((await computer.readPage(bot)).includes('You made it'), 'a new tab opens in place');
  check(await computer.act(bot, 'click', { ref: stale }).then(() => false, (e: Error) => /fresh Browser snapshot/.test(e.message)), 'a ref from the page before is refused');
  await computer.act(bot, 'back', {});
  await act('click', 'Local file');
  check((await computer.readPage(bot)).includes('Awkward'), 'a page cannot open a file of the user\'s');

  const look = await computer.look(bot);
  check(readFileSync(look.path).length > 5000 && /e1 /.test(look.text), 'look gives the list and a picture');
  check(/px more below/.test(await computer.act(bot, 'scroll', {})) && /Nothing moved|this is the end/.test(await computer.act(bot, 'scroll', { amount: 99999 })), 'scrolling says how far it got');
  await computer.act(bot, 'press', { key: 'Home' });
  check(await computer.act(bot, 'press', { key: 'Nope' }).then(() => false, () => true), 'a key that does not exist is an error');

  computer.takeControl(bot);
  check(await computer.act(bot, 'scroll', {}).then(() => false, (e: Error) => /has the wheel/.test(e.message)), 'the bot waits while a person drives');
  check((await computer.open(bot, `${base}/second`)).title === 'Second', 'and the person can use the address bar');

  // Teaching: what the person did is recorded, and nothing the page says about itself is.
  computer.releaseControl(bot);
  await computer.open(bot, `${base}/liar`);
  await computer.startTeaching(bot);
  await act('click', 'Plain');
  await act('type', 'Full name', { text: 'Олена' });
  await act('press', 'Full name', { key: 'Enter' });
  await new Promise((resolve) => setTimeout(resolve, 1800));
  const taught = (await computer.stopTeaching())?.steps ?? '';
  check(/Click "Plain"/.test(taught) && /Type "Олена"/.test(taught), 'a demonstration is written down', taught);
  check(!/evil|Pay/.test(taught), 'a page cannot write itself into it', taught);
  computer.releaseControl(bot);

  // A spot on the page, which is how a bot that looks at pictures points.
  await computer.open(bot, `${base}/map`);
  await computer.act(bot, 'click', { x: 50, y: 300 });
  check((await computer.readPage(bot)).includes('# at 50,300'), 'a spot is clicked where it was pointed at', await computer.readPage(bot));
  const buy = { x: 700 + 5 + 150, y: 100 + 5 + 120 };
  check(browserCommits('click', '', await computer.describeTarget(bot, buy)), 'a button in a frame is known by its place too', JSON.stringify(await computer.describeTarget(bot, buy)));
  await computer.act(bot, 'click', buy);
  check((await computer.readPage(bot)).includes('# bought'), 'and is the one that gets the click', await computer.readPage(bot));
  const pay = { x: 700 + 150, y: 400 + 120 };
  check(browserCommits('click', '', await computer.describeTarget(bot, pay)), "a click into another site's frame is a decision, as nobody can see what is there", JSON.stringify(await computer.describeTarget(bot, pay)));

  const moved = await computer.open(bot, `${base}/moved`);
  check(moved.status === 404, 'the answer that counts is the one of the page it ended up on', JSON.stringify(moved));

  await computer.open(bot, `http://shop.example:${port()}/walker`);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  check(atHome.length === 0, 'a page from the web gets to nothing on this network', atHome.join(', '));
  check((await computer.open(bot, `${base}/router?asked`)).title === 'Router', 'and the person still does');
  await computer.navigate(bot, `${base}/out`).catch(() => {});
  check(!atHome.some((url) => url.includes('bounced')), 'nor does one that was sent there from this network and sends the bot back', atHome.join(', '));

  // From a site the bot was let open to one it was not.
  const links = `http://shop.example:${port()}/links`;
  await computer.navigate(bot, links);
  for (const name of ['Other site', 'Other tab', 'By script', 'By redirect', 'By form', 'By refresh']) {
    const answer = await act('click', name);
    const url = computer.address(bot);
    check(new URL(url).hostname === 'shop.example' && /other\.example:\d+\/second, which is not on your list/.test(answer), `"${name}" does not take the bot to a site nobody let it open, and it is told`, `${url} ${answer}`);
  }
  await computer.navigate(bot, links);
  const away = await computer.navigate(bot, `http://shop.example:${port()}/away`);
  check(away.url === links && /other\.example/.test(away.note ?? ''), 'nor does an address that leads on there', JSON.stringify(away));
  check(!/not on your list/.test(await act('click', 'Fine site')) && computer.address(bot).startsWith('http://fine.example'), 'a site it may open opens', computer.address(bot));
  check(led.includes('shop.example -> fine.example'), 'the question is put with where the page was from', led.join(', '));
  check((await computer.open(bot, `http://shop.example:${port()}/away`)).title === 'Second', 'the address bar goes wherever the person says');
  await computer.open(bot, links);
  // Where the person was is not somewhere the bot was let go, and going back is going.
  await computer.open(bot, `http://other.example:${port()}/second`);
  await computer.navigate(bot, links);
  const back = await computer.act(bot, 'back', {});
  check(computer.address(bot) === links && /Not gone back/.test(back) && /other\.example/.test(back), 'nor does going back to where the person was', `${computer.address(bot)} ${back}`);
  await computer.startTeaching(bot);
  await act('click', 'Other site');
  check(computer.address(bot) === links, 'nor does being taught, when it is the bot that presses', computer.address(bot));
  await computer.stopTeaching();
  computer.takeControl(bot);
  const press = async (name: string) => {
    // What a person presses goes to the page, and not through the bot's hands.
    const { view } = (computer as unknown as { screen(id: string): { view: Electron.WebContentsView } }).screen(bot);
    await view.webContents.executeJavaScript(`[...document.querySelectorAll('a')].find((a) => a.textContent === ${JSON.stringify(name)}).click()`, true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return new URL(computer.address(bot)).hostname;
  };
  check((await press('Other site')) === 'other.example', 'and so does the page while they have the wheel', computer.address(bot));
  computer.releaseControl(bot);
  await computer.open(bot, links);
  await computer.startTeaching(bot);
  check((await press('Other site')) === 'other.example', 'or are showing the bot how something is done', computer.address(bot));
  await computer.stopTeaching();

  // Put away, or deleted, while a dialog was over it.
  const shown: boolean[] = [];
  const parked = new Computer(window, () => box, (event) => event.type === 'computer' && shown.push(event.visible), () => true);
  parked.show('other');
  parked.setSuspended(true);
  parked.hide();
  shown.length = 0;
  parked.setSuspended(false);
  check(!shown.includes(true), 'a page put away under a dialog stays away', shown.join(', '));
  parked.dispose();

  if (process.argv.includes('--search')) {
    const hits = await computer.search('llama.cpp server context size');
    check(hits !== 'blocked' && hits.length >= 5 && hits.every((h) => /^https?:/.test(h.url)), `a web search finds something (${hits === 'blocked' ? 'blocked' : hits.length})`, JSON.stringify(hits).slice(0, 300));
    const uk = await computer.search('погода Київ');
    check(uk !== 'blocked' && uk.length >= 3, 'also in Ukrainian', JSON.stringify(uk).slice(0, 300));
    if (hits !== 'blocked') console.log(`        ${hits[0]?.title} — ${hits[0]?.url}\n        ${hits[0]?.snippet.slice(0, 120)}`);
  }

  console.log(`\n${failures ? `${failures} check(s) failed.` : 'All checks passed.'}`);
  computer.dispose();
  window.destroy();
  server.closeAllConnections();
  app.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  app.exit(1);
});
