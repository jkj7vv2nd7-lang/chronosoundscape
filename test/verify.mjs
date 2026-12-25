import { chromium } from '/home/hatch/workspace/kanji-game/node_modules/playwright-core/index.mjs';
const exe='/home/hatch/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome';
const browser=await chromium.launch({executablePath:exe,args:['--no-sandbox','--autoplay-policy=no-user-gesture-required']});
let pass=0,fail=[];
const ok=(n,c,extra='')=>{c?pass++:fail.push(n); console.log(c?'PASS':'FAIL',n,extra)};
async function newPage(vp,touch){
  const ctx=await browser.newContext({viewport:vp,hasTouch:touch,isMobile:touch,acceptDownloads:true});
  const page=await ctx.newPage(); page._errs=[]; page._ext=[];
  page.on('pageerror',e=>page._errs.push(e.message.slice(0,200)));
  page.on('console',m=>{if(m.type()==='error')page._errs.push(m.text().slice(0,200))});
  page.on('request',r=>{const u=r.url(); if(!u.startsWith('http://localhost:8991')&&!u.startsWith('data:')&&!u.startsWith('blob:'))page._ext.push(u)});
  await page.goto('http://localhost:8991/',{waitUntil:'load'});
  await page.waitForTimeout(700);
  return [ctx,page];
}
async function tap(page,sel){
  const box=await page.locator(sel).boundingBox();
  if(!box) throw new Error('no box '+sel);
  await page.touchscreen.tap(box.x+box.width/2, box.y+box.height/2);
  await page.waitForTimeout(250);
}

/* ===== PC ===== */
let [ctx,page]=await newPage({width:1280,height:900},false);
ok('title', (await page.title()).includes('ChronoSoundscape'));
ok('env buttons 4', await page.locator('.envBtn').count()===4);
ok('pads 8', await page.locator('.pad').count()===8);
ok('voices 5', await page.locator('.voice').count()===5);
ok('default motif 6', await page.evaluate(()=>CSS_APP.state.motif.length===6));

// 音楽計算
const calc=await page.evaluate(()=>{
  const inv=CSS_APP.transformDegrees([0,2,4,5],'inversion');
  const ret=CSS_APP.transformDegrees([0,2,4,5],'retrograde');
  const sched=CSS_APP.buildSchedule();
  const byId={}; sched.voices.forEach(v=>byId[v.id]=v);
  return {inv,ret,loop:sched.loopBeats,
    orig:byId.original.notes.map(n=>[n.midi,n.start]),
    canon:byId.canon.notes.map(n=>[n.midi,n.start]),
    poly:byId.polyrhythm.notes.map(n=>Math.round(n.start*1000)/1000),
    invNotes:byId.inversion.notes.map(n=>n.midi)};
});
console.log('CALC',JSON.stringify(calc));
ok('inversion degrees', calc.inv.join()==='0,-2,-4,-5');
ok('retrograde degrees', calc.ret.join()==='5,4,2,0');
ok('original midis C major', calc.orig.map(x=>x[0]).join()==='60,64,67,69,67,64');
ok('canon delay 2 + octave', calc.canon[0][0]===72 && calc.canon[0][1]===2);
ok('polyrhythm 3:2 steps', calc.poly.join()==='0,0.667,1.333,2,2.667,3.333');
ok('inversion midis in scale', calc.invNotes.join()==='60,57,53,52,53,57');
ok('loop beats multiple of 4', calc.loop%4===0 && calc.loop>=8);

// MIDI生成とパース照合
const midi=await page.evaluate(()=>{
  const bytes=CSS_APP.buildMidiBytes();
  return Array.from(bytes);
});
function parseMidi(bytes){
  let p=0;
  const str=n=>{const s=String.fromCharCode(...bytes.slice(p,p+n));p+=n;return s};
  const u32=()=>{const v=(bytes[p]<<24)|(bytes[p+1]<<16)|(bytes[p+2]<<8)|bytes[p+3];p+=4;return v>>>0};
  const u16=()=>{const v=(bytes[p]<<8)|bytes[p+1];p+=2;return v};
  const magic=str(4), hlen=u32(), format=u16(), ntrk=u16(), ppq=u16();
  const tracks=[];
  for(let t=0;t<ntrk;t++){
    const tm=str(4), tlen=u32(), end=p+tlen;
    let tick=0, running=0; const notes=[], metas=[];
    const vlq=()=>{let v=0;while(true){const b=bytes[p++];v=(v<<7)|(b&0x7F);if(!(b&0x80))break}return v};
    while(p<end){
      tick+=vlq();
      let st=bytes[p];
      if(st&0x80){running=st;p++}else st=running;
      if(st===0xFF){const type=bytes[p++];const len=vlq();const data=bytes.slice(p,p+len);p+=len;metas.push({tick,type,data})}
      else if(st===0xF0||st===0xF7){const len=vlq();p+=len}
      else{
        const hi=st&0xF0;
        if(hi===0x90||hi===0x80){const note=bytes[p],vel=bytes[p+1];p+=2;
          if(hi===0x90&&vel>0)notes.push({tick,note,vel,ch:st&0x0F,off:null});
          else{const open=notes.find(n=>n.note===note&&n.off===null);if(open)open.off=tick}}
        else if(hi===0xC0||hi===0xD0){p+=1}
        else{p+=2}
      }
    }
    p=end; tracks.push({notes,metas});
  }
  return {magic,format,ntrk,ppq,tracks};
}
const parsed=parseMidi(midi);
console.log('MIDI',parsed.magic,parsed.format,'tracks',parsed.ntrk,'ppq',parsed.ppq,
  parsed.tracks.map(t=>t.notes.length));
ok('midi magic MThd', parsed.magic==='MThd');
ok('midi format 1', parsed.format===1);
ok('midi ppq 480', parsed.ppq===480);
ok('midi tracks = tempo + 4 voices', parsed.ntrk===5);
const tempoMeta=parsed.tracks[0].metas.find(m=>m.type===0x51);
const usPerBeat=tempoMeta?(tempoMeta.data[0]<<16)|(tempoMeta.data[1]<<8)|tempoMeta.data[2]:0;
ok('midi tempo 92bpm', Math.abs(60000000/usPerBeat-92)<0.01, String(usPerBeat));
const schedNotes=await page.evaluate(()=>CSS_APP.buildSchedule().voices.map(v=>v.notes.map(n=>[Math.round(n.start*480),n.midi])));
let midiMatch=true;
schedNotes.forEach((vn,i)=>{
  const mn=parsed.tracks[i+1].notes.map(n=>[n.tick,n.note]);
  if(JSON.stringify(mn)!==JSON.stringify(vn)) midiMatch=false;
});
ok('midi notes match schedule', midiMatch);
ok('midi note-offs present', parsed.tracks.slice(1).every(t=>t.notes.every(n=>n.off!==null&&n.off>n.tick)));

// 環境音4種 開始/停止
for(const id of ['rain','wind','cafe','subway']){
  await page.click('#env-'+id);
  await page.waitForTimeout(500);
  const on=await page.evaluate(()=>({env:CSS_APP.envOn,state:CSS_APP.audioState}));
  ok('env on '+id, on.env.includes(id)&&on.state==='running', JSON.stringify(on));
  await page.click('#env-'+id);
  await page.waitForTimeout(300);
  const off=await page.evaluate(()=>CSS_APP.envOn);
  ok('env off '+id, !off.includes(id));
}
// 重ね掛け
await page.click('#env-rain'); await page.click('#env-cafe');
await page.waitForTimeout(400);
ok('env layered rain+cafe', await page.evaluate(()=>CSS_APP.envOn.length===2));
await page.click('#envStopAll'); await page.waitForTimeout(300);
ok('env stop all', await page.evaluate(()=>CSS_APP.envOn.length===0));

// モチーフ編集
await page.click('#motifClear');
ok('motif cleared', await page.evaluate(()=>CSS_APP.state.motif.length===0));
const pads=page.locator('.pad');
await pads.nth(0).click(); await pads.nth(2).click(); await pads.nth(4).click();
ok('motif 3 notes via pads', await page.evaluate(()=>CSS_APP.state.motif.join()==='0,2,4'));
await page.selectOption('#presetSel','1');
await page.waitForTimeout(300);
ok('preset aurora', await page.evaluate(()=>CSS_APP.state.motif.join()==='4,3,2,1,2,0'&&CSS_APP.state.scale==='minor'));
// 8音上限
await page.evaluate(()=>{CSS_APP.state.motif=[0,1,2,3,4,5,6,7]});
await pads.nth(0).click();
ok('motif max 8', await page.evaluate(()=>CSS_APP.state.motif.length===8));
await page.selectOption('#presetSel','0'); await page.waitForTimeout(200);

// 演奏開始/停止とスケジュール記録
const before=await page.evaluate(()=>CSS_APP.scheduledLog.length);
await page.click('#env-rain');
await page.click('#playBtn');
await page.waitForTimeout(1600);
const during=await page.evaluate(()=>({playing:CSS_APP.playing,log:CSS_APP.scheduledLog.length,
  voices:[...new Set(CSS_APP.scheduledLog.map(x=>x.voice))]}));
console.log('PLAY',JSON.stringify(during));
ok('playing true', during.playing===true);
ok('notes scheduled', during.log>before+10);
ok('multiple voices scheduled', during.voices.length>=3, during.voices.join(','));
ok('stop enabled', await page.locator('#stopBtn').isEnabled());
await page.click('#stopBtn');
await page.waitForTimeout(300);
ok('stopped', await page.evaluate(()=>CSS_APP.playing===false));
await page.click('#envStopAll');

// MIDIダウンロード
const [download]=await Promise.all([page.waitForEvent('download'), page.click('#midiBtn')]);
const dlPath=await download.path();
ok('midi download filename', download.suggestedFilename().endsWith('.mid'), download.suggestedFilename());
ok('midi download exists', !!dlPath);

ok('pc no console errors', page._errs.length===0, page._errs.join(' | '));
ok('pc no external requests', page._ext.length===0, page._ext.join(','));
ok('pc no h-overflow', await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
await ctx.close();

/* ===== スマホ390 実座標タッチ ===== */
[ctx,page]=await newPage({width:390,height:844},true);
ok('phone no h-overflow', await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),
  await page.evaluate(()=>document.documentElement.scrollWidth+'/'+window.innerWidth));
await tap(page,'#env-wind');
ok('phone env wind on by tap', await page.evaluate(()=>CSS_APP.envOn.includes('wind')));
await page.evaluate(()=>document.getElementById('playBtn').scrollIntoView({block:'center'}));
await page.waitForTimeout(300);
await tap(page,'#playBtn');
await page.waitForTimeout(1200);
ok('phone playing by tap', await page.evaluate(()=>CSS_APP.playing===true));
await tap(page,'#stopBtn');
ok('phone stopped by tap', await page.evaluate(()=>CSS_APP.playing===false));
await page.evaluate(()=>document.getElementById('envStopAll').scrollIntoView({block:'center'}));
await page.waitForTimeout(300);
await tap(page,'#envStopAll');
ok('phone env stopped', await page.evaluate(()=>CSS_APP.envOn.length===0));
ok('phone guide visible', await page.locator('#guideBar').isVisible());
ok('phone no console errors', page._errs.length===0, page._errs.join(' | '));
ok('phone no external requests', page._ext.length===0, page._ext.join(','));
await ctx.close();

await browser.close();
console.log('\nRESULT pass='+pass+' fail='+fail.length+(fail.length?' :: '+fail.join(', '):''));
process.exit(fail.length?1:0);
