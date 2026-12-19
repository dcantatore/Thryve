import { generateOpenApiDocument } from 'trpc-to-openapi'
import { z } from 'zod'
import { ReadingsBody, ReadingsOutcome } from '../hardware/readings'
import { appRouter } from './routers/app'

export function openApiDocument(baseUrl: string) {
  const doc = generateOpenApiDocument(appRouter, {
    title: 'seedypod core API',
    description: 'Local, cloud-free control of a Gardyn hydroponic tower. LAN-only; no authentication.',
    version: '1.0.0',
    baseUrl,
    docsUrl: 'https://seedypod.github.io/developers/api',
  })
  // The one route listed here that isn't a tRPC procedure: it has its own token and per-reading answers.
  doc.paths = { ...doc.paths, '/readings': readingsPath() }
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
      description: 'Readings are stored in canonical units (pH, mS/cm, °C); µS/cm and °F are converted and any other unit is refused. Each needs a time with an offset: up to 5 minutes ahead of the unit\'s clock, and as far back as 90 days, which is stored as history. The newest reading of a quantity is its current value while it is younger than three times `source.interval_s` (60 s unless given), at most 15 minutes. One source per quantity: the unit\'s own probe wins, then the first source to post it. A reading that can\'t be taken is listed in `refused` and never fails the batch, and one sent twice is stored once.',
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
