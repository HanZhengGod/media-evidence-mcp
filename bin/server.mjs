#!/usr/bin/env node
import { rootsFrom, listMedia, probeMedia, frameMedia, audioMedia, limits } from '../lib/media.mjs';
import { once } from 'node:events';

const rootArgs=process.argv.slice(2);
if(rootArgs.includes('--help')){
  console.error('Usage: media-evidence-mcp --root ABSOLUTE_DIRECTORY [--root ABSOLUTE_DIRECTORY ...]');
  process.exit(0);
}
const paths=[];
for(let i=0;i<rootArgs.length;i+=2){
  if(rootArgs[i]!=='--root'||!rootArgs[i+1]){console.error('Expected --root absolute directory');process.exit(1);}
  paths.push(rootArgs[i+1]);
}
let roots;
try{roots=rootsFrom(paths);}catch{console.error('Invalid media root configuration');process.exit(1);}

const root={type:'string',description:'Root ID returned by list_roots'};
const rel={type:'string',description:'Relative path with forward slashes; no absolute paths or URLs'};
const common={root,path:rel};
const schema=(properties,required=[])=>({type:'object',additionalProperties:false,properties,required});
const tools=[
  {name:'list_roots',description:'List configured root IDs and server limits; no absolute host paths are exposed.',inputSchema:schema({})},
  {name:'list_media',description:'List a bounded immediate directory of approved local media files and subdirectories.',inputSchema:schema({...common,cursor:{type:'string',description:'Single-use nextCursor from the preceding page for this directory'},limit:{type:'integer',minimum:1,maximum:100}},['root'])},
  {name:'probe_media',description:'Read selected technical metadata and SHA-256 of the exact source snapshot.',inputSchema:schema(common,['root','path'])},
  {name:'read_frame',description:'Decode a still image or first eligible video frame at or after requested relative timestamp, with measured PTS and inline PNG.',inputSchema:schema({...common,at:{type:'number',minimum:0,maximum:600},maxEdge:{type:'integer',minimum:64,maximum:1024},inline:{type:'boolean',description:'Set false to return metadata and hash only'}},['root','path'])},
  {name:'read_audio',description:'Decode bounded audio window from media into inline PCM16 WAV, with actual PTS coverage and hashes. No model processing.',inputSchema:schema({...common,start:{type:'number',minimum:0,maximum:600},duration:{type:'number',minimum:0.01,maximum:10},sampleRate:{enum:[16000,24000,48000]},channels:{enum:[1,2]},inline:{type:'boolean',description:'Set false to return metadata and hash only'}},['root','path'])}
].map(t=>({...t,annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:t.name!=='list_media',openWorldHint:false}}));
const textBlock=x=>({type:'text',text:JSON.stringify(x)});
function verifyArgs(tool,args){
  if(!args||typeof args!=='object'||Array.isArray(args))throw Error('Arguments must be an object');
  const s=tool.inputSchema;
  for(const k of s.required)if(!Object.hasOwn(args,k))throw Error('Missing required argument: '+k);
  for(const [k,v] of Object.entries(args)){
    if(!Object.hasOwn(s.properties,k))throw Error('Unexpected argument');
    const p=s.properties[k];
    if(p.type==='string'&&typeof v!=='string')throw Error('Invalid string argument');
    if(p.type==='number'&&!(typeof v==='number'&&Number.isFinite(v)))throw Error('Invalid number argument');
    if(p.type==='boolean'&&typeof v!=='boolean')throw Error('Invalid boolean argument');
    if(p.type==='integer'&&!Number.isInteger(v))throw Error('Invalid integer argument');
    if(p.enum&&!p.enum.includes(v))throw Error('Invalid enum argument');
    if(p.minimum!==undefined&&v<p.minimum||p.maximum!==undefined&&v>p.maximum)throw Error('Argument outside limits');
  }
}
function safeError(err) {
  // Do not echo OS path errors, FFmpeg logs or arbitrary user strings to clients.
  if(err?.code)return 'Media operation failed ('+String(err.code).replace(/[^A-Z0-9_]/g,'')+')';
  if(err instanceof SyntaxError)return 'Invalid JSON or decoder metadata';
  return err instanceof Error?err.message:'Media operation failed';
}
function call(name,args) {
  const tool=tools.find(t=>t.name===name);
  if(!tool)return {isError:true,content:[textBlock({error:'Unknown tool'})]};
  try{
    verifyArgs(tool,args);
    if(name==='list_roots')return {content:[textBlock({roots:roots.map(r=>({id:r.id})),limits})]};
    if(name==='list_media')return {content:[textBlock(listMedia(roots,args))]};
    if(name==='probe_media')return {content:[textBlock(probeMedia(roots,args))]};
    const isFrame=name==='read_frame', out=isFrame?frameMedia(roots,args):audioMedia(roots,args);
    return {content:[textBlock(out.meta),...(args.inline===false?[]:[{type:isFrame?'image':'audio',data:out.bytes.toString('base64'),mimeType:out.meta.mimeType}])]};
  }catch(err){return {isError:true,content:[textBlock({error:safeError(err)})]};}
}
const protocol=['2025-06-18','2025-11-25'];
let initialized=false;
const MAX_LINE=65536;
function reply(req,result){return {jsonrpc:'2.0',id:req.id,result};}
function error(id,code,message){return {jsonrpc:'2.0',id, error:{code,message}};}
function handle(line){
  let r;try{r=JSON.parse(line);}catch{return error(null,-32700,'Parse error');}
  if(!r||r.jsonrpc!=='2.0'||typeof r.method!=='string'||Array.isArray(r))return error(null,-32600,'Invalid request');
  if(!Object.hasOwn(r,'id'))return null;
  if(!(typeof r.id==='string'||Number.isSafeInteger(r.id)))return error(null,-32600,'Invalid request ID');
  if(r.method==='initialize'){
    if(typeof r.params?.protocolVersion!=='string')return error(r.id,-32602,'Invalid initialize parameters');
    initialized=true; return reply(r,{protocolVersion:protocol.includes(r.params.protocolVersion)?r.params.protocolVersion:'2025-11-25',capabilities:{tools:{listChanged:false}},serverInfo:{name:'media-evidence-mcp',version:'0.1.0'}});
  }
  if(r.method==='ping')return reply(r,{});
  if(!initialized)return error(r.id,-32000,'Initialize first');
  if(r.method==='tools/list')return reply(r,{tools});
  if(r.method==='tools/call'){
    if(typeof r.params?.name!=='string')return error(r.id,-32602,'Missing tool name');
    return reply(r,call(r.params.name,r.params.arguments??{}));
  }
  return error(r.id,-32601,'Method not found');
}
async function write(obj){
  if(obj&&!process.stdout.write(JSON.stringify(obj)+'\n'))await once(process.stdout,'drain');
}
let buf=Buffer.alloc(0),discard=false;
for await(const chunk of process.stdin){
  let start=0;
  for(let i=0;i<chunk.length;i++)if(chunk[i]===10){
    const part=chunk.subarray(start,i);start=i+1;
    if(discard||buf.length+part.length>MAX_LINE){await write(error(null,-32600,'Message too large'));discard=false;buf=Buffer.alloc(0);continue;}
    const line=Buffer.concat([buf,part]).toString('utf8');buf=Buffer.alloc(0);
    if(line.trim())await write(handle(line));
  }
  if(discard)continue;
  const tail=chunk.subarray(start);
  if(buf.length+tail.length>MAX_LINE){discard=true;buf=Buffer.alloc(0);}else buf=Buffer.concat([buf,tail]);
}
