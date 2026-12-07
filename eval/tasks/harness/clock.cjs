const realDate = Date
const fixed = realDate.parse(process.env.EVAL_NOW)
globalThis.Date = new Proxy(realDate, {
  construct(target, args, receiver) {
    return Reflect.construct(target, args.length ? args : [fixed], receiver)
  },
  apply() {
    return new realDate(fixed).toString()
  },
  get(target, key, receiver) {
    return key === 'now' ? () => fixed : Reflect.get(target, key, receiver)
  },
})
