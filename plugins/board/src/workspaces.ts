import type {Context} from '@deepseek-ai/cordis'

// WorkingDirectory changes cwd; the default policy still uses immutable header.cwd.
// Adapt both policy reads and the public execution boundaries: ctx.get() reads
// used by stock tools bypass Cordis's property-read adapter waterfall.
export function createWorkspaces(ctx:Context){
 const paths=new Map<string,string>()
 const assigned=(policy:unknown)=>{
  if(!policy||typeof policy!=='object')return policy
  const sessionId=Reflect.get(policy,'sessionId'),path=typeof sessionId==='string'?paths.get(sessionId):undefined
  return path?{...policy,workspaceRoot:path}:policy
 }
 const fsPolicyIndex:Record<string,number>={writeText:4,editText:4,patchText:4,deleteFile:3,moveFile:4}
 ctx.on('internal/get',(_scope,name,_error,next)=>{
  const service:unknown=next()
  if(!['sandboxPolicy','fs','sandbox'].includes(name)||!service||typeof service!=='object')return service
  return new Proxy(service,{get(target,key){
   const value=Reflect.get(target,key,target)
   if(typeof value!=='function')return value
   if(name==='sandboxPolicy'&&key==='resolve')return(request:unknown={})=>assigned(value.call(target,request))
   const index=name==='sandbox'&&key==='confine'?1:name==='fs'&&typeof key==='string'&&Object.hasOwn(fsPolicyIndex,key)?fsPolicyIndex[key]:undefined
   if(index!==undefined)return(...args:unknown[])=>{args[index]=assigned(args[index]);return value.apply(target,args)}
   return value.bind(target)
  }})
 })
 return{set:(id:string,path:string)=>paths.set(id,path),get:(id:string)=>paths.get(id),delete:(id:string)=>paths.delete(id)}
}
