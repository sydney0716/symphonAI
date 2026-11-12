/// <reference lib="esnext.disposable" />
import type {Context} from '@deepseek-ai/cordis'
import type {SessionId} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'

/** Read the public direct-child catalog at one retained session cut. */
export async function directChildren(ctx:Context,parentId:string,signal:AbortSignal){
 using observation=await ctx.sessionQuery.observeSession(parentId as SessionId,{signal})
 const catalog=observation.projections?.values.subagentCatalog
 if(catalog===undefined)throw new Error('The direct-child catalog is unavailable.')
 return [...catalog]
}
