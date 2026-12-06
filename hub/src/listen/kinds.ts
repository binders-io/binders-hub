// Every source a listener can hear, imported once so each has said what it can do before anything asks.
import './email.ts'
import './slack.ts'
import './teams.ts'
import './sms.ts'

export { sources } from './sources.ts'
