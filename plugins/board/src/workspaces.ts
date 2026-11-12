import type {Context} from '@deepseek-ai/cordis'

// WorkingDirectory changes execution cwd, while Harness's default policy uses
// immutable session.header.cwd. Adapt the public policy face for host-assigned
// worktrees, so reused agents remain confined to their current approved tree.
export function createWorkspaces(ctx:Context){
 const paths=new Map<string,string>()
 ctx.on('internal/get',(_scope,name,_error,next)=>{
  const service:unknown=next()
  if(name!=='sandboxPolicy'||!service||typeof service!=='object')return service
  return new Proxy(service,{get(target,key){
   const value=Reflect.get(target,key,target)
   if(key!=='resolve'||typeof value!=='function')return typeof value==='function'?value.bind(target):value
   return(request:{session?:{id:string}}={})=>{
    const policy=value.call(target,request),path=request.session?paths.get(request.session.id):undefined
    return path?{...policy,workspaceRoot:path}:policy
   }
  }})
 })
 return{set:(id:string,path:string)=>paths.set(id,path),get:(id:string)=>paths.get(id),delete:(id:string)=>paths.delete(id)}
}
