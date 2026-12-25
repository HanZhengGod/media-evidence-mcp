import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const limits=Object.freeze({maxSourceBytes:128*1024*1024,maxDuration:600,maxFrameSearch:2,maxAudioSeconds:10,maxOutputBytes:2*1024*1024,maxEntryScan:500,maxList:100,maxListingNames:8192,maxListingSessions:8,cursorTtlMs:60000,subprocessTimeout:25000});
const formatMap={'.mp4':'mov','.mov':'mov','.m4a':'mov','.m4v':'mov','.mkv':'matroska','.webm':'matroska','.wav':'wav','.mp3':'mp3','.ogg':'ogg','.opus':'ogg','.flac':'flac','.png':'png_pipe','.jpg':'jpeg_pipe','.jpeg':'jpeg_pipe','.webp':'webp_pipe'};
const stillFormats=new Set(['png_pipe','jpeg_pipe','webp_pipe']);
const sha=b=>createHash('sha256').update(b).digest('hex');
const fail=m=>{throw Error(m);};
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const num=(v,min,max,name)=>{if(!finite(v)||v<min||v>max)fail('Invalid '+name);return v;};
const integer=(v,min,max,name)=>{num(v,min,max,name);if(!Number.isInteger(v))fail('Invalid '+name);return v;};
const numeric=v=>v==null||v==='N/A'||v===''?null:Number.isFinite(Number(v))?Number(v):null;
const contained=(root,target)=>{const rel=path.relative(root,target);return rel===''||(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep));};
const statEq=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function safePart(part) {
  return part!==''&&part!=='.'&&part!=='..'&&!/[\x00-\x1f\\/:*?"<>|]/.test(part)&&!/[. ]$/.test(part)&&!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part);
}
function formatOf(file) {return formatMap[path.extname(file).toLowerCase()]||null;}
export function rootsFrom(paths) {
  if(!paths.length||paths.length>16)fail('Provide 1 to 16 --root directories');
  return paths.map((p,i)=>{
    if(!path.isAbsolute(p))fail('Roots must be absolute directories');
    // Reject UNC paths (including device/extended path syntax). Decoding never uses remote URLs.
    if(/^\\\\/.test(p)||/^\/\//.test(p))fail('Network/device roots not supported');
    const canonical=fs.realpathSync(p);
    if(/^\\\\/.test(canonical)||/^\/\//.test(canonical)||!fs.statSync(canonical).isDirectory())fail('Root must be a local directory');
    return {id:'r'+(i+1),canonical};
  });
}
function locate(roots,id,rel,dir=false) {
  const root=roots.find(r=>r.id===id);
  if(!root)fail('Unknown root');
  if(typeof rel!=='string'||rel.length>1024||(!dir&&!rel))fail('Invalid relative path');
  const parts=rel?rel.split('/'):[];
  if(parts.some(x=>!safePart(x)))fail('Unsafe relative path component');
  let current=root.canonical;
  for(const part of parts){
    current=path.join(current,part);
    const st=fs.lstatSync(current);
    if(st.isSymbolicLink())fail('Symbolic links/junctions are not allowed');
    const canonical=fs.realpathSync(current);
    if(!contained(root.canonical,canonical))fail('Path escapes root');
    current=canonical;
  }
  const st=fs.lstatSync(current,{bigint:true});
  if(dir?!st.isDirectory():!st.isFile())fail(dir?'Expected directory':'Expected regular media file');
  return {current,st,root};
}
// A cursor belongs to one configured roots array, directory and server instance.
// Build the sorted snapshot incrementally instead of rescanning past old pages.
const listings=new Map();
function discard(s){
  listings.delete(s.token);clearTimeout(s.timer);
  if(s.dir){s.dir.closeSync();s.dir=null;}
}
function nextToken(s){
  listings.delete(s.token);clearTimeout(s.timer);s.token=randomUUID();
  listings.set(s.token,s);
  s.timer=setTimeout(()=>discard(s),limits.cursorTtlMs);s.timer.unref();
  return s.token;
}
function describeEntry(roots,root,rel,e){
  try{
    const {st}=locate(roots,root,rel,e.directory);
    if(e.directory)return {path:rel,type:'directory'};
    if(st.nlink===1n)return {path:rel,type:'media',bytes:Number(st.size),withinSourceLimit:st.size<=BigInt(limits.maxSourceBytes)};
  }catch{/* inaccessible, replaced or disappeared */}
}
export function listMedia(roots,{root,path:rel='',limit=50,cursor}){
  integer(limit,1,limits.maxList,'limit');
  const {current,st}=locate(roots,root,rel,true);
  let s;
  if(cursor!==undefined){
    s=listings.get(cursor);
    if(!s||s.roots!==roots||s.root!==root||s.rel!==rel)fail('Invalid or expired listing cursor; restart listing');
  }else{
    if(listings.size>=limits.maxListingSessions)fail('Too many active listings; finish a cursor or wait for expiry');
    s={roots,root,rel,current,st,dir:fs.opendirSync(current),names:[],offset:0};
  }
  let scanned=0;const entries=[];
  try{
    if(current!==s.current||!statEq(st,s.st))fail('Directory changed; restart listing');
    if(s.dir){
      while(scanned<limits.maxEntryScan){
        const e=s.dir.readSync();
        if(!e){s.dir.closeSync();s.dir=null;s.names.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);break;}
        scanned++;
        if(!safePart(e.name)||e.isSymbolicLink()||!(e.isDirectory()||e.isFile()&&formatOf(e.name)))continue;
        if(s.names.length>=limits.maxListingNames)fail('Directory exceeds listing snapshot capacity; use smaller directories');
        s.names.push({name:e.name,directory:e.isDirectory()});
      }
    }
    if(!s.dir){
      let checked=0;
      while(s.offset<s.names.length && entries.length<limit && checked++<limits.maxEntryScan){
        const e=s.names[s.offset++],sub=rel?rel+'/'+e.name:e.name;
        const entry=describeEntry(roots,root,sub,e);if(entry)entries.push(entry);
      }
    }
    if(!statEq(s.st,locate(roots,root,rel,true).st))fail('Directory changed; restart listing');
    const truncated=!!s.dir||s.offset<s.names.length;
    const nextCursor=truncated?nextToken(s):null;
    if(!truncated)discard(s);
    return {root,path:rel,entries,truncated,scanned,nextCursor,scanning:!!s.dir};
  }catch(err){discard(s);throw err;}
}
function snapshot(roots,id,rel,fn){
  const a=locate(roots,id,rel),format=formatOf(rel);
  if(!format)fail('Unsupported extension');
  if(a.st.nlink!==1n||a.st.size<1n||a.st.size>BigInt(limits.maxSourceBytes))fail('Source empty, hard-linked or exceeds size limit');
  const fd=fs.openSync(a.current,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  let data,temp;
  try{
    const initial=fs.fstatSync(fd,{bigint:true});
    if(!initial.isFile()||initial.nlink!==1n||!statEq(initial,a.st))fail('Source changed while opening');
    data=Buffer.alloc(Number(initial.size));let offset=0;
    while(offset<data.length){const n=fs.readSync(fd,data,offset,data.length-offset,offset);if(!n)fail('Source changed while reading');offset+=n;}
    const end=fs.fstatSync(fd,{bigint:true}),again=locate(roots,id,rel);
    if(!statEq(initial,end)||!statEq(initial,again.st)||again.current!==a.current)fail('Source changed while reading');
  }finally{fs.closeSync(fd);}
  temp=fs.mkdtempSync(path.join(os.tmpdir(),'media-evidence-'));
  try{
    const file=path.join(temp,'snapshot'+path.extname(rel).toLowerCase());
    fs.writeFileSync(file,data,{mode:0o600,flag:'wx'});
    return fn({file,format,source:{root:id,path:rel,sha256:sha(data),bytes:data.length}});
  }finally{try{fs.rmSync(temp,{recursive:true,force:true,maxRetries:2});}catch{console.error('Temporary snapshot cleanup failed');}}
}
function run(exe,args,maxBuffer=limits.maxOutputBytes){
  const r=spawnSync(exe,args,{shell:false,windowsHide:true,encoding:null,timeout:limits.subprocessTimeout,maxBuffer,stdio:['ignore','pipe','pipe'],cwd:os.tmpdir()});
  if(r.error)fail(r.error.code==='ETIMEDOUT'?'Decoder deadline exceeded':r.error.code==='ENOBUFS'?'Decoder output exceeded limit':'Decoder unavailable');
  if(r.status!==0)fail('Decoder rejected input or options');
  return {stdout:r.stdout,stderr:r.stderr.toString('utf8')};
}
function inputOptions(s) {
  // Explicit demuxer: no playlists, URL probing or arbitrary input flags. MOV references disabled.
  return ['-protocol_whitelist','file,pipe','-f',s.format,...(s.format==='mov'?['-enable_drefs','0','-use_absolute_path','0']:[])];
}
function probeSnapshot(s) {
  const args=['-v','error','-max_alloc','134217728',...inputOptions(s),'-show_entries',
    'format=duration,start_time,format_name:stream=index,codec_type,codec_name,width,height,sample_rate,channels,start_time,duration,time_base,avg_frame_rate,r_frame_rate',
    '-of','json','-i',s.file];
  const m=JSON.parse(run('ffprobe',args,256*1024).stdout.toString('utf8'));
  const streams=(m.streams||[]).map(x=>({index:x.index,type:x.codec_type,codec:x.codec_name,width:x.width,height:x.height,sampleRate:numeric(x.sample_rate),channels:x.channels,startTime:numeric(x.start_time),duration:numeric(x.duration),timeBase:x.time_base,averageFrameRate:x.avg_frame_rate,reportedFrameRate:x.r_frame_rate}));
  if(!streams.length||streams.length>32)fail('Unsupported stream count');
  for(const x of streams){
    if(x.type==='video'&&(!Number.isInteger(x.width)||!Number.isInteger(x.height)||x.width*x.height>16777216||x.width>8192||x.height>8192))fail('Video dimensions outside limits');
    if(x.type==='audio'&&(!x.sampleRate||x.sampleRate>192000||!x.channels||x.channels>8))fail('Audio stream outside limits');
  }
  const duration=numeric(m.format?.duration),startTime=numeric(m.format?.start_time);
  if(!stillFormats.has(s.format)&&(duration===null||duration<=0||duration>limits.maxDuration))fail('Unknown or oversized source duration');
  return {source:s.source,container:m.format?.format_name,duration,startTime,streams};
}
export function probeMedia(roots,{root,path:rel}){return snapshot(roots,root,rel,probeSnapshot);}
function originOf(meta,stream){return meta.startTime??stream.startTime??0;}
const decimal=v=>v.toFixed(6);
function frameMediaSnapshot(s,at,width) {
  const meta=probeSnapshot(s),video=meta.streams.find(x=>x.type==='video');
  if(!video)fail('No video stream');
  const still=stillFormats.has(s.format),origin=originOf(meta,video);
  if(still&&at!==0)fail('Still images accept timestamp 0 only');
  if(!still&&at>=meta.duration)fail('Requested time outside source');
  const absolute=origin+at,stop=absolute+limits.maxFrameSearch;
  const scale='scale=w=min(iw\\,'+width+'):h=min(ih\\,'+width+'):force_original_aspect_ratio=decrease';
  const filter=still?scale+',showinfo':'select=gte(t\\,'+decimal(absolute)+')*lt(t\\,'+decimal(stop)+'),'+scale+',showinfo';
  const seek=still?[]:['-ss',decimal(Math.max(0,at-0.25)),'-t',decimal(limits.maxFrameSearch+0.5)];
  const args=['-hide_banner','-nostdin','-v','info','-max_alloc','134217728','-copyts',...seek,...inputOptions(s),'-threads','2','-i',s.file,'-map','0:'+video.index,'-an','-sn','-dn','-filter_threads','1','-vf',filter,'-frames:v','1','-fps_mode','passthrough','-c:v','png','-threads','1','-f','image2pipe','pipe:1'];
  const {stdout,stderr}=run('ffmpeg',args);
  if(!stdout.length)fail('No decoded frame in requested search window');
  const found=stderr.match(/Parsed_showinfo[^[]*?pts:\s*(-?\d+)\s+pts_time:\s*(-?[\d.eE+-]+)/);
  if(!found&&!still)fail('Decoder did not report a frame timestamp');
  const tb=stderr.match(/Parsed_showinfo[^\r\n]*?config in time_base:\s*(\d+)\/(\d+)/);
  const sourcePts=found?(tb?Number(found[1])*Number(tb[1])/Number(tb[2]):Number(found[2])):null;
  const actual=sourcePts===null?null:sourcePts-origin;
  if(!still&&(!finite(actual)||actual<at-0.0001||actual>=at+limits.maxFrameSearch+0.0001))fail('Decoded timestamp outside requested window');
  return {meta:{source:s.source,requestedSeconds:at,actualSeconds:still?null:actual,decodedPtsSeconds:sourcePts,decodedPtsTicks:found?found[1]:null,decodedTimeBase:tb?tb[1]+'/'+tb[2]:null,timelineOriginSeconds:origin,selection:still?'still-image':'first eligible decoded frame within bounded search; not nearest frame',imageSha256:sha(stdout),imageBytes:stdout.length,mimeType:'image/png',resizedToMaxEdge:width},bytes:stdout};
}
export function frameMedia(roots,{root,path:rel,at=0,maxEdge=768}){
  num(at,0,limits.maxDuration,'at');integer(maxEdge,64,1024,'maxEdge');
  return snapshot(roots,root,rel,s=>frameMediaSnapshot(s,at,maxEdge));
}
function wav(pcm,rate,channels) {
  const h=Buffer.alloc(44);
  h.write('RIFF',0);h.writeUInt32LE(pcm.length+36,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);
  h.writeUInt16LE(channels,22);h.writeUInt32LE(rate,24);h.writeUInt32LE(rate*channels*2,28);h.writeUInt16LE(channels*2,32);h.writeUInt16LE(16,34);
  h.write('data',36);h.writeUInt32LE(pcm.length,40);return Buffer.concat([h,pcm]);
}
export function audioMedia(roots,{root,path:rel,start=0,duration=2,sampleRate=24000,channels=1}){
  num(start,0,limits.maxDuration,'start');num(duration,0.01,limits.maxAudioSeconds,'duration');
  if(![16000,24000,48000].includes(sampleRate)||![1,2].includes(channels))fail('Unsupported sample rate or channel count');
  return snapshot(roots,root,rel,s=>{
    const meta=probeSnapshot(s),audio=meta.streams.find(x=>x.type==='audio');
    if(!audio)fail('No audio stream');
    if(start>=meta.duration)fail('Requested time outside source');
    const origin=originOf(meta,audio),end=Math.min(start+duration,meta.duration),absolute=origin+start;
    const filter='aresample='+sampleRate+',atrim=start='+decimal(absolute)+':end='+decimal(origin+end)+',ashowinfo';
    const args=['-hide_banner','-nostdin','-v','info','-max_alloc','134217728','-copyts','-ss',decimal(Math.max(0,start-0.25)),'-t',decimal(end-start+0.5),...inputOptions(s),'-threads','2','-i',s.file,'-map','0:'+audio.index,'-vn','-sn','-dn','-filter_threads','1','-af',filter,'-ac',String(channels),'-ar',String(sampleRate),'-c:a','pcm_s16le','-f','s16le','pipe:1'];
    const {stdout,stderr}=run('ffmpeg',args);
    if(!stdout.length||stdout.length%(2*channels))fail('No complete PCM samples in requested window');
    const frames=[...stderr.matchAll(/Parsed_ashowinfo[^\r\n]*?pts:\s*(-?\d+)\s+pts_time:\s*(-?[\d.eE+-]+)[^\r\n]*?nb_samples:\s*(\d+)/g)].map(x=>({pts:Number(x[1]),time:Number(x[2]),samples:Number(x[3])}));
    const samples=stdout.length/(2*channels),loggedSamples=frames.reduce((a,x)=>a+x.samples,0);
    if(!frames.length||loggedSamples!==samples)fail('Could not reconcile decoded timestamps and PCM sample count');
    const first=frames[0],last=frames.at(-1),actualStart=first.pts/sampleRate-origin,actualEnd=(last.pts+last.samples)/sampleRate-origin;
    let discontinuities=0;for(let i=1;i<frames.length;i++)if(frames[i].pts!==frames[i-1].pts+frames[i-1].samples)discontinuities++;
    if(actualStart<start-1/sampleRate-0.000001||actualEnd>end+1/sampleRate+0.000001)fail('Decoded audio exceeded requested window');
    const bytes=wav(stdout,sampleRate,channels);
    return {meta:{source:s.source,requestedStartSeconds:start,requestedDurationSeconds:duration,clippedEndSeconds:end,timelineOriginSeconds:origin,actualStartSeconds:actualStart,actualEndSeconds:actualEnd,decodedSamplesPerChannel:samples,decodedDurationSeconds:samples/sampleRate,timestampDiscontinuities:discontinuities,sampleRate,channels,pcmSha256:sha(stdout),wavSha256:sha(bytes),wavBytes:bytes.length,mimeType:'audio/wav',conversion:'decoded PCM16; resampled/downmixed or upmixed as requested'},bytes};
  });
}
