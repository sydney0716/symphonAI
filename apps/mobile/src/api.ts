import type { Computer, GetRoutes, PostRoutes } from '../../../plugins/board/src/mobile/protocol'
import { transport } from './platform'

type Get<Path, Route = GetRoutes> = Route extends [infer Pattern, infer Response] ? Path extends Pattern ? Response : never : never
type Post<Path, Route = PostRoutes> = Route extends [infer Pattern, unknown, unknown] ? Path extends Pattern ? Route : never : never

export const ownerPath = <Tail extends string>(owner: Computer, tail: Tail) => `/v1/computers/${owner}/${tail}` as const
export function get<Path extends GetRoutes[0]>(path: Path, query?: Record<string, string | undefined>) {
  const args = Object.entries(query ?? {}).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${encodeURIComponent(value)}`]).join('&')
  return transport.request('GET', args ? `${path}?${args}` : path) as Promise<Get<Path>>
}
export function post<Path extends PostRoutes[0]>(path: Path, body: Post<NoInfer<Path>>[1]) {
  return transport.request('POST', path, body) as Promise<Post<Path>[2]>
}
