import {createServer} from 'node:http';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {parseEnvFile} from '../../secrets.js';
const host='http://127.0.0.1:18766',port=62504;
const key=parseEnvFile(await readFile('/Users/vinson/.dsh/aura-secrets.env','utf8')).AURA_QUICKTALK_TOKEN;
const audio=await readFile('/Users/vinson/Projects/local/aura-musetalk-1.5/single-task-cwD5/input/reply.wav');
const evidence='/Users/vinson/Projects/local/aura-h3-same-source-20261130';await mkdir(evidence,{recursive:true});
const server=createServer(async(req,res)=>{try{
 const origin=req.headers.origin;if(origin&&origin!==`http://127.0.0.1:${port}`){res.writeHead(403).end();return;}
 if(req.headers.host!==`127.0.0.1:${port}`){res.writeHead(403).end();return;}
 if(req.url==='/listening.mp4'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'video/mp4','Cache-Control':'no-store'}).end(await readFile(new URL('../../assets/runtime/short-hair/live-h3-listen-768x976.mp4',import.meta.url)));return;}
 if(req.url==='/'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'}).end(await readFile(new URL('./index.html',import.meta.url)));return;}
 if(req.url==='/recording'&&req.method==='POST'){let size=0,chunks=[];for await(const c of req){size+=c.length;if(size>100*1024*1024)throw Error('recording too large');chunks.push(c);}await writeFile(evidence+'/browser.webm',Buffer.concat(chunks));res.end('{}');return;}
 if(req.url==='/evidence'&&req.method==='POST'){let size=0,chunks=[];for await(const c of req){size+=c.length;if(size>1024*1024)throw Error('too large');chunks.push(c);}const data=JSON.parse(Buffer.concat(chunks));await writeFile(evidence+'/browser.json',JSON.stringify(data,null,2));res.end('{}');return;}
 if(!/^\/v1\/live\/(offer|[a-zA-Z0-9-]+(?:\/(audio|interrupt|state))?)$/.test(req.url)){res.writeHead(404).end();return;}
 let size=0,chunks=[];for await(const c of req){size+=c.length;if(size>256*1024)throw Error('too large');chunks.push(c);}
 const isAudio=req.url.endsWith('/audio');
 const response=await fetch(host+req.url,{method:req.method,headers:{authorization:'Bearer '+key,'content-type':isAudio?'audio/wav':'application/json',...(req.headers['x-quicktalk-epoch']?{'X-QuickTalk-Epoch':req.headers['x-quicktalk-epoch']}:{})},body:['GET','HEAD'].includes(req.method)?undefined:isAudio?audio:Buffer.concat(chunks),signal:AbortSignal.timeout(60000)});
 res.writeHead(response.status,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(Buffer.from(await response.arrayBuffer()));
 }catch(e){res.writeHead(502,{'Content-Type':'application/json'}).end(JSON.stringify({error:e.message}));}});
server.listen(port,'127.0.0.1',()=>console.log('Live preview on loopback '+port));
