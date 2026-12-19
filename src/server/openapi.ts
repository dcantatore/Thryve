import { generateOpenApiDocument } from 'trpc-to-openapi'
import { z } from 'zod'
import { ReadingsBody, ReadingsOutcome } from '../hardware/readings'
import { EventsQuery, EventsReply, MAX_EVENTS, MAX_SPAN_DAYS } from '../telemetry/events'
import { appRouter } from './routers/app'

export function openApiDocument(baseUrl: string) {
  const doc = generateOpenApiDocument(appRouter, {
    title: 'seedypod core API',
    description: 'Local, cloud-free control of a Gardyn hydroponic tower. LAN-only; no authentication.',
    version: '1.0.0',
    baseUrl,
    docsUrl: 'https://seedypod.github.io/developers/api',
  })
  // The routes listed here that aren't tRPC procedures: a device's, with its own token.
  doc.paths = { ...doc.paths, '/readings': readingsPath(), '/events': eventsPath() }
  doc.components = { ...doc.components, securitySchemes: { ...doc.components?.securitySchemes, SourceToken: { type: 'http', scheme: 'bearer', description: 'An external source\'s token, from `POST /external-sources`' } } }
  return doc
}

type Doc = ReturnType<typeof generateOpenApiDocument>
type PathItem = NonNullable<Doc['paths']>[string]
type Schema = NonNullable<NonNullable<Doc['components']>['schemas']>[string]

/** A zod schema as the document's JSON Schema (OpenAPI 3.1 takes 2020-12 as it is). */
const schema = (s: z.ZodType): Schema => {
  const { $schema, ...rest } = z.toJSONSchema(s)
  void $schema
  return rest as Schema
}

const refusal = (description: string) => ({ description, content: { 'application/json': { schema: schema(z.object({ error: z.string() })) } } })

/** `POST /api/readings` (ADR 0033), which server/app.ts serves ahead of the API-key guard. */
function readingsPath(): PathItem {
  return {
    post: {
      operationId: 'readings-post',
      summary: 'Post pH, EC and water-temperature readings from a device outside the unit',
      description: 'Readings are stored in canonical units (pH, mS/cm, °C); µS/cm and °F are converted and any other unit is refused. Each needs a time with an offset: up to 5 minutes ahead of the unit\'s clock, and as far back as 90 days, which is stored as history. The newest reading of a quantity is its current value while it is younger than three times `source.interval_s` (60 s unless given), at most 15 minutes. One source per quantity: the unit\'s own probe wins, then the first source to post it. A reading that can\'t be taken is listed in `refused` and never fails the batch, and one sent twice is stored once. A device that sends `source.boost_port` is told when the pump runs, so it can read faster (ADR 0035): the unit posts `{ "reason": "pump", "for_s": N }` to `/api/boost` on that port, at the address the batch came from, and a batch without the field stops it.',
      tags: ['sensors'],
      security: [{ SourceToken: [] }],
      requestBody: { required: true, content: { 'application/json': { schema: schema(ReadingsBody) } } },
      responses: {
        200: { description: 'How many readings became current, how many were stored as history only, and which were refused', content: { 'application/json': { schema: schema(ReadingsOutcome) } } },
        400: refusal('The body isn\'t JSON of this shape'),
        401: refusal('The token is missing, unknown or revoked'),
        413: refusal('Over 1,000 readings or 1 MB'),
        503: refusal('Send the batch again; what was taken of it is stored once. The unit\'s clock hasn\'t been set by a time server and it has just started or some readings are ahead of it, or its card refused the history'),
      },
    },
  }
}

/** `GET /api/events` (ADR 0034), served ahead of the API-key guard like `POST /api/readings`. */
function eventsPath(): PathItem {
  const query = schema(EventsQuery) as { properties: Record<string, Schema> }
  const param = (name: string, required: boolean, description: string) => ({ name, in: 'query' as const, required, description, schema: query.properties[name] as Schema })
  return {
    get: {
      operationId: 'events-get',
      summary: 'When the grow light was on, when the pump ran and when the tank was topped off, to draw behind a chart',
      description: `Every event that overlaps [from, to), by start and then kind. \`start\` and \`end\` are the event's own bounds, not clipped to the window; \`end\` is null while it is still going. Kinds: \`light\` (with \`level\`, its brightness from 0 to 1; a brightness change ends one event and starts the next) \`pump\`, and \`top-up\` (a top-off from the tank log, an instant whose \`end\` is its \`start\`, with \`label\` \`detected\` when the EC readings showed it or \`logged\` when someone entered it); \`dose\` is reserved, and a client ignores kinds it doesn't know. Events are what the unit saw happen, never the schedule: an event ends where the unit stopped watching (a restart, the hardware daemon offline), and the light has none from before the unit began recording them. Pump runs from before then are read from the pump's current, to the minute, for the last 90 days. A window is at most ${MAX_SPAN_DAYS} days. Past ${MAX_EVENTS.toLocaleString('en')} events the oldest are dropped and \`truncated\` is true.`,
      tags: ['sensors'],
      security: [{ SourceToken: [] }],
      parameters: [
        param('from', true, 'Start of the window: RFC 3339 with an offset or Z'),
        param('to', true, 'End of the window, after `from`'),
        param('kinds', false, 'Comma-separated kinds, such as `light,pump`; every kind when left out or empty. An unknown kind is not an error: it returns nothing and is left out of `kinds` in the reply'),
      ],
      responses: {
        200: { description: 'The window, the kinds answered for, and their events', content: { 'application/json': { schema: schema(EventsReply) } } },
        400: refusal('`from` or `to` is missing or not a time with an offset, `from` isn\'t before `to`, or the window is too long'),
        401: refusal('The token is missing, unknown or revoked'),
        503: refusal('Ask again later: the unit has just started and its clock isn\'t set yet'),
      },
    },
  }
}
