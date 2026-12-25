import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import readline from 'node:readline';
import {rootsFrom,listMedia,probeMedia,frameMedia,audioMedia,limits} from '../lib/media.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'media-evidence-tests-')),root=path.join(dir,'root');
fs.mkdirSync(root);
const roots=rootsFrom([root]);
function ff(...args){const r=spawnSync('ffmpeg',['-hide_banner','-v','error','-nostdin','-y',...args],{encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);}
before(()=>{
  ff('-f','lavfi','-i','testsrc2=size=160x120:rate=10:duration=2','-f','lavfi','-i','sine=frequency=1000:sample_rate=48000:duration=2','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-c:a','aac','-shortest',path.join(root,'fixture.mp4'));
  ff('-f','lavfi','-i','testsrc2=size=160x120:rate=30000/1001:duration=2','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-output_ts_offset','2',path.join(root,'offset.mp4'));
  ff('-f','lavfi','-i','sine=frequency=1000:sample_rate=48000:duration=2','-c:a','pcm_s16le',path.join(root,'tone.wav'));
  ff('-f','lavfi','-i','anullsrc=r=8000:cl=mono','-t','601','-c:a','pcm_s16le',path.join(root,'too-long.wav'));
  ff('-f','lavfi','-i','color=c=red:size=64x64','-frames:v','1','-threads','1',path.join(root,'still.png'));
  fs.writeFileSync(path.join(root,'bad.mp4'),'not video');
  fs.writeFileSync(path.join(dir,'outside.wav'),'outside');
  fs.writeFileSync(path.join(root,'unlisted.txt'),'not media');
});
after(()=>fs.rmSync(dir,{recursive:true,force:true}));
test('root inventory and source hash',()=>{
  const list=listMedia(roots,{root:'r1'});
  assert.ok(list.entries.some(e=>e.path==='fixture.mp4'));assert.ok(!list.entries.some(e=>e.path==='unlisted.txt'));
  const meta=probeMedia(roots,{root:'r1',path:'fixture.mp4'});
  assert.equal(meta.source.sha256,sha(fs.readFileSync(path.join(root,'fixture.mp4'))));
  assert.equal(meta.streams.find(x=>x.type==='video').width,160);
  assert.equal(meta.streams.find(x=>x.type==='audio').sampleRate,48000);
  assert.ok(Math.abs(meta.duration-2)<0.1);
});
test('video frame exact decoded PTS at fractional request and image hash',()=>{
  const r=frameMedia(roots,{root:'r1',path:'fixture.mp4',at:0.35});
  assert.ok(Math.abs(r.meta.actualSeconds-0.4)<1e-6,JSON.stringify(r.meta));
  assert.equal(r.meta.imageSha256,sha(r.bytes));
  assert.equal(r.bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  const again=frameMedia(roots,{root:'r1',path:'fixture.mp4',at:0.35});
  assert.equal(again.meta.imageSha256,r.meta.imageSha256);
});
test('standalone image and missing track errors',()=>{
  const r=frameMedia(roots,{root:'r1',path:'still.png'});
  assert.equal(r.meta.actualSeconds,null);assert.equal(r.meta.selection,'still-image');
  assert.throws(()=>audioMedia(roots,{root:'r1',path:'still.png'}),/No audio stream/);
  assert.throws(()=>frameMedia(roots,{root:'r1',path:'tone.wav'}),/No video stream/);
});
test('audio window measured 48kHz sample count, headers and hash',()=>{
  const r=audioMedia(roots,{root:'r1',path:'tone.wav',start:0.35,duration:0.4,sampleRate:48000});
  assert.equal(r.meta.decodedSamplesPerChannel,19200,JSON.stringify(r.meta));
  assert.ok(Math.abs(r.meta.actualStartSeconds-0.35)<1e-6);
  assert.ok(Math.abs(r.meta.actualEndSeconds-0.75)<1e-6);
  assert.equal(r.meta.timestampDiscontinuities,0);
  assert.equal(r.bytes.toString('ascii',0,4),'RIFF');assert.equal(r.bytes.readUInt32LE(4),r.bytes.length-8);
  assert.equal(r.bytes.readUInt32LE(40),38400);assert.equal(sha(r.bytes),r.meta.wavSha256);
  assert.equal(sha(r.bytes.subarray(44)),r.meta.pcmSha256);
});
test('audio from muxed video, resampling and EOF clipping',()=>{
  const r=audioMedia(roots,{root:'r1',path:'fixture.mp4',start:0.5,duration:0.2,sampleRate:24000,channels:2});
  assert.equal(r.meta.decodedSamplesPerChannel,4800);assert.equal(r.meta.channels,2);
  assert.equal(r.meta.source.sha256,frameMedia(roots,{root:'r1',path:'fixture.mp4',at:0.5}).meta.source.sha256);
  assert.equal(r.bytes.readUInt16LE(22),2);
  const end=audioMedia(roots,{root:'r1',path:'tone.wav',start:1.9,duration:0.5,sampleRate:48000});
  assert.equal(end.meta.decodedSamplesPerChannel,4800);assert.ok(Math.abs(end.meta.actualEndSeconds-2)<1e-6);
});
test('traversal, malformed files, bounds and root errors',()=>{
  for(const p of ['../outside.wav','/outside.wav','C:/outside.wav','https://example.com/no.wav','x\\..\\outside.wav','bad.mp4:secret']){
    assert.throws(()=>probeMedia(roots,{root:'r1',path:p}),/Unsafe/);
  }
  assert.throws(()=>probeMedia(roots,{root:'unknown',path:'tone.wav'}),/Unknown root/);
  assert.throws(()=>probeMedia(roots,{root:'r1',path:'bad.mp4'}),/Decoder/);
  assert.throws(()=>probeMedia(roots,{root:'r1',path:'too-long.wav'}),/duration/);
  assert.throws(()=>audioMedia(roots,{root:'r1',path:'tone.wav',duration:11}),/Invalid duration/);
  assert.throws(()=>frameMedia(roots,{root:'r1',path:'fixture.mp4',at:3}),/outside source/);
  assert.throws(()=>frameMedia(roots,{root:'r1',path:'fixture.mp4',at:NaN}),/Invalid at/);
  const big=path.join(root,'big.wav');fs.closeSync(fs.openSync(big,'w'));fs.truncateSync(big,limits.maxSourceBytes+1);
  assert.throws(()=>probeMedia(roots,{root:'r1',path:'big.wav'}),/size limit/);
});
test('symlink/junction escape and hardlink reject',()=>{
  const outside=path.join(dir,'outside-dir');fs.mkdirSync(outside);fs.copyFileSync(path.join(root,'tone.wav'),path.join(outside,'outside.wav'));
  const link=path.join(root,'escape');
  fs.symlinkSync(outside,link,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>probeMedia(roots,{root:'r1',path:'escape/outside.wav'}),/Symbolic|escapes/);
  const hard=path.join(root,'hard.wav');fs.linkSync(path.join(outside,'outside.wav'),hard);
  assert.throws(()=>probeMedia(roots,{root:'r1',path:'hard.wav'}),/hard-linked/);
});
const server=fileURLToPath(new URL('../bin/server.mjs',import.meta.url));
test('real MCP stdio initialize, list, image/audio calls and invalid args',async t=>{
  const cp=spawn(process.execPath,[server,'--root',root],{stdio:['pipe','pipe','pipe']});
  t.after(()=>{cp.stdin.end();cp.kill();});
  cp.stderr.resume();
  const reader=readline.createInterface({input:cp.stdout}),iterator=reader[Symbol.asyncIterator]();
  let counter=0;
  const send=async(method,params={})=>{
    const id=++counter;cp.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    const {value,done}=await iterator.next();assert.equal(done,false);
    const response=JSON.parse(value);assert.equal(response.id,id);return response;
  };
  const init=await send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}});
  assert.equal(init.result.protocolVersion,'2025-11-25');assert.ok(init.result.capabilities.tools);
  cp.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  assert.equal((await send('tools/list')).result.tools.length,5);
  const listing=path.join(root,'pagination');fs.mkdirSync(listing);
  const expected=Array.from({length:515},(_,i)=>String(i).padStart(3,'0')+'.wav');
  for(const name of [...expected].reverse())fs.writeFileSync(path.join(listing,name),'');
  const page=async(args)=>{const r=await send('tools/call',{name:'list_media',arguments:{root:'r1',path:'pagination',limit:100,...args}});return {err:r.result.isError,body:JSON.parse(r.result.content[0].text)};};
  let result=await page({});assert.equal(result.err,undefined);assert.equal(result.body.scanning,true);
  const first=result.body.nextCursor;
  assert.ok((await page({cursor:first,path:'..'})).err);
  assert.ok((await page({cursor:first,path:''})).err);
  assert.ok((await page({cursor:first,limit:101})).err);
  const names=[];
  for(let n=0;n<10;n++){
    const {entries,nextCursor,truncated,scanned}=result.body;
    assert.ok(scanned<=500 && entries.length<=100);assert.equal(!!nextCursor,truncated);
    names.push(...entries.map(e=>e.path));if(!nextCursor)break;
    result=await page({cursor:nextCursor});assert.equal(result.err,undefined);
  }
  assert.deepEqual(names,expected.map(name=>'pagination/'+name));
  assert.ok((await page({cursor:first})).err);
  const open=(await page({})).body.nextCursor;
  fs.writeFileSync(path.join(listing,'another.wav'),'');
  const future=new Date(Date.now()+2000);fs.utimesSync(listing,future,future);
  assert.ok((await page({cursor:open})).err);
  const a=await send('tools/call',{name:'read_frame',arguments:{root:'r1',path:'fixture.mp4',at:0.35}});
  assert.equal(a.result.isError,undefined,JSON.stringify(a.result.content[0]));assert.equal(a.result.content[1].type,'image');
  const m=JSON.parse(a.result.content[0].text);assert.equal(m.imageSha256,sha(Buffer.from(a.result.content[1].data,'base64')));
  const b=await send('tools/call',{name:'read_audio',arguments:{root:'r1',path:'tone.wav',start:0.1,duration:0.1}});
  assert.equal(b.result.isError,undefined,JSON.stringify(b.result.content[0]));assert.equal(b.result.content[1].type,'audio');
  const metadata=await send('tools/call',{name:'read_audio',arguments:{root:'r1',path:'tone.wav',start:0.1,duration:0.1,inline:false}});
  assert.equal(metadata.result.content.length,1);assert.equal(metadata.result.isError,undefined);
  const z=await send('tools/call',{name:'probe_media',arguments:{root:'r1',path:'../outside.wav',extra:'evil'}});
  assert.equal(z.result.isError,true);
  cp.stdin.write('{bad\n');assert.equal(JSON.parse((await iterator.next()).value).error.code,-32700);
  cp.stdin.write('x'.repeat(70000)+'\n');assert.equal(JSON.parse((await iterator.next()).value).error.code,-32600);
  assert.deepEqual((await send('ping')).result,{});
});

test('contiguous WAV windows preserve exact sample bytes in synthetic fixture',()=>{
  const request={root:'r1',path:'tone.wav',sampleRate:48000};
  const left=audioMedia(roots,{...request,start:0.35,duration:0.15});
  const right=audioMedia(roots,{...request,start:0.5,duration:0.25});
  const combined=audioMedia(roots,{...request,start:0.35,duration:0.4});
  assert.deepEqual(Buffer.concat([left.bytes.subarray(44),right.bytes.subarray(44)]),combined.bytes.subarray(44));
  assert.equal(left.meta.actualEndSeconds,right.meta.actualStartSeconds);
});

test('nonzero container start and fractional frame rate retain source-origin mapping',()=>{
  const p=probeMedia(roots,{root:'r1',path:'offset.mp4'});
  assert.ok(Math.abs(p.startTime-2)<0.01);
  const r=frameMedia(roots,{root:'r1',path:'offset.mp4',at:0.35,maxEdge:64});
  assert.ok(r.meta.decodedTimeBase);
  assert.ok(r.meta.actualSeconds>=0.35 && r.meta.actualSeconds<0.39,JSON.stringify(r.meta));
  assert.ok(Math.abs(r.meta.decodedPtsSeconds-r.meta.timelineOriginSeconds-r.meta.actualSeconds)<1e-7);
  assert.ok(r.bytes.readUInt32BE(16)<=64 && r.bytes.readUInt32BE(20)<=64);
});
