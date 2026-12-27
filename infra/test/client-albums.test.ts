import { Annotations, Match } from "aws-cdk-lib/assertions"
import {
  behaviors,
  bucketId,
  clientPublicKey,
  distribution,
  originOf,
  stack,
  template,
} from "./synth-site"

const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
const ALL_VIEWER_EXCEPT_HOST_HEADER = "b689b0a8-53d0-40ab-baf2-68738e2966ac"

const privateId = bucketId("PrivateBucket")
const [distributionId] = Object.keys(template.findResources("AWS::CloudFront::Distribution"))
const behavior = (pattern: string) => behaviors.find((b) => b.PathPattern === pattern)
const only = (type: string) => {
  const entries = Object.entries(template.findResources(type))
  expect(entries).toHaveLength(1)
  const [id, { Properties }] = entries[0]
  return { id, properties: Properties }
}

// A template value as text, with each reference as ${LogicalId} or ${LogicalId.Attribute}.
const text = (value: any): string => {
  if (typeof value === "string") return value
  if (value.Ref) return `\${${value.Ref}}`
  if (value["Fn::GetAtt"]) return `\${${value["Fn::GetAtt"].join(".")}}`
  if (value["Fn::Join"]) return value["Fn::Join"][1].map(text).join(value["Fn::Join"][0])
  throw new Error(`Not text: ${JSON.stringify(value)}`)
}

const functionWith = (timeout: number) => {
  const found = Object.entries(template.findResources("AWS::Lambda::Function")).filter(
    ([, { Properties }]) => Properties.Timeout === timeout,
  )
  expect(found).toHaveLength(1)
  return { id: found[0][0], properties: found[0][1].Properties }
}
const unlock = functionWith(10)
const zip = functionWith(15 * 60)

// Everything a function's role allows, apart from the managed policy for its logs.
const statementsOf = ({ properties }: { properties: any }) => {
  const roleId = properties.Role["Fn::GetAtt"][0]
  const role = template.findResources("AWS::IAM::Role")[roleId].Properties
  expect(role.Policies).toBeUndefined()
  expect(role.ManagedPolicyArns.map(text)).toEqual([
    "arn:${AWS::Partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
  ])
  return Object.values(template.findResources("AWS::IAM::Policy"))
    .filter(({ Properties }) => Properties.Roles.some((r: any) => r.Ref === roleId))
    .flatMap(({ Properties }) => Properties.PolicyDocument.Statement)
    .map(({ Effect, Action, Resource, Condition }) => ({
      effect: Effect,
      actions: [Action].flat().sort(),
      resources: [Resource].flat().map(text),
      ...(Condition && { condition: Condition }),
    }))
}

const headersOf = (pattern: string) => {
  const policyId = behavior(pattern).ResponseHeadersPolicyId.Ref
  return template.findResources("AWS::CloudFront::ResponseHeadersPolicy")[policyId].Properties
    .ResponseHeadersPolicyConfig
}
const NO_INDEX = { Header: "X-Robots-Tag", Value: "noindex", Override: true }

test("CloudFront may read only p/* in the private bucket, for this distribution only", () => {
  const policies = Object.values(template.findResources("AWS::S3::BucketPolicy")).filter(
    ({ Properties }) => Properties.Bucket.Ref === privateId,
  )
  expect(policies).toHaveLength(1)
  const allowed = policies[0].Properties.PolicyDocument.Statement.filter(
    (statement: any) => statement.Effect === "Allow",
  )

  expect(allowed).toHaveLength(1)
  const [{ Action, Principal, Resource, Condition }] = allowed
  expect(Action).toBe("s3:GetObject")
  expect(Principal).toEqual({ Service: "cloudfront.amazonaws.com" })
  expect(text(Resource)).toBe(`\${${privateId}.Arn}/p/*`)
  expect(Object.keys(Condition)).toEqual(["StringEquals"])
  expect(Object.keys(Condition.StringEquals)).toEqual(["AWS:SourceArn"])
  expect(text(Condition.StringEquals["AWS:SourceArn"])).toBe(
    `arn:\${AWS::Partition}:cloudfront::111111111111:distribution/\${${distributionId}}`,
  )
})

test("only the /p/ behaviors need a signed cookie, from this stack's key", () => {
  const publicKey = only("AWS::CloudFront::PublicKey")
  const keyGroup = only("AWS::CloudFront::KeyGroup")
  expect(publicKey.properties.PublicKeyConfig.EncodedKey).toBe(clientPublicKey)
  expect(keyGroup.properties.KeyGroupConfig.Items).toEqual([{ Ref: publicKey.id }])

  const protectedBehaviors = [distribution.DefaultCacheBehavior, ...behaviors].filter(
    (b) => b.TrustedKeyGroups,
  )
  expect(protectedBehaviors.map((b) => b.PathPattern)).toEqual(["/p/*/album.json", "/p/*"])
  for (const b of protectedBehaviors) expect(b.TrustedKeyGroups).toEqual([{ Ref: keyGroup.id }])
})

test("album.json and the API are never cached", () => {
  expect(behavior("/p/*/album.json").CachePolicyId).toBe(CACHING_DISABLED)
  expect(behavior("/api/*").CachePolicyId).toBe(CACHING_DISABLED)
  expect(headersOf("/p/*/album.json").CustomHeadersConfig.Items).toContainEqual({
    Header: "Cache-Control",
    Value: "no-store",
    Override: true,
  })
})

test.each(["/client/*", "/p/*/album.json", "/p/*"])("%s sends noindex and no-referrer", (pattern) => {
  const headers = headersOf(pattern)
  expect(headers.CustomHeadersConfig.Items).toContainEqual(NO_INDEX)
  expect(headers.SecurityHeadersConfig.ReferrerPolicy).toEqual({
    ReferrerPolicy: "no-referrer",
    Override: true,
  })
})

test("only album.json is told not to be stored", () => {
  for (const pattern of ["/client/*", "/p/*"]) {
    expect(headersOf(pattern).CustomHeadersConfig.Items).toEqual([NO_INDEX])
  }
})

test("/client/* also sends the headers of the managed security policy", () => {
  const { ReferrerPolicy, ...others } = headersOf("/client/*").SecurityHeadersConfig
  expect(others).toEqual({
    StrictTransportSecurity: { AccessControlMaxAgeSec: 31536000, Override: false },
    ContentTypeOptions: { Override: true },
    FrameOptions: { FrameOption: "SAMEORIGIN", Override: false },
    XSSProtection: { Protection: true, ModeBlock: true, Override: false },
  })
})

test("every /client/ address gets the client page", () => {
  const { id, properties } = only("AWS::CloudFront::Function")
  expect(behavior("/client/*").FunctionAssociations).toEqual([
    { EventType: "viewer-request", FunctionARN: { "Fn::GetAtt": [id, "FunctionARN"] } },
  ])

  const handler = new Function(`${properties.FunctionCode}; return handler`)()
  for (const uri of ["/client/AAAAAAAAAAAAAAAAAAAAAA", "/client/", "/client/a/b.js"]) {
    const request = { method: "GET", uri, headers: {} }
    expect(handler({ request })).toEqual({ method: "GET", uri: "/client.html", headers: {} })
  }
})

test("/api/* passes POSTs on to the API, without the Host header", () => {
  const api = only("AWS::ApiGatewayV2::Api")
  const { AllowedMethods, OriginRequestPolicyId } = behavior("/api/*")
  expect(AllowedMethods).toContain("POST")
  expect(OriginRequestPolicyId).toBe(ALL_VIEWER_EXCEPT_HOST_HEADER)

  const origin = originOf(behavior("/api/*"))
  expect(text(origin.DomainName)).toBe(`\${${api.id}}.execute-api.us-west-2.\${AWS::URLSuffix}`)
  expect(origin.OriginPath).toBeUndefined()
  expect(origin.CustomOriginConfig.OriginProtocolPolicy).toBe("https-only")
})

test("the API has only POST /api/unlock, throttled", () => {
  expect(only("AWS::ApiGatewayV2::Route").properties.RouteKey).toBe("POST /api/unlock")
  expect(text(only("AWS::ApiGatewayV2::Integration").properties.IntegrationUri)).toBe(
    `\${${unlock.id}.Arn}`,
  )
  const stage = only("AWS::ApiGatewayV2::Stage").properties
  // Any other name would become part of the path.
  expect(stage.StageName).toBe("$default")
  expect(stage.AutoDeploy).toBe(true)
  expect(stage.DefaultRouteSettings).toEqual({ ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 })
})

test("unlock may only read access/* and the signing key", () => {
  const parameter = "arn:${AWS::Partition}:ssm:us-west-2:111111111111:parameter/photos/client-signing-key"
  const statements = statementsOf(unlock)
  const decrypt = statements.find(({ actions }) => actions.includes("kms:Decrypt"))!

  expect(statements).toHaveLength(4)
  expect(statements).toEqual(
    expect.arrayContaining([
      { effect: "Allow", actions: ["s3:GetObject"], resources: [`\${${privateId}.Arn}/access/*`] },
      {
        effect: "Allow",
        actions: ["s3:ListBucket"],
        resources: [`\${${privateId}.Arn}`],
        condition: { StringLike: { "s3:prefix": "access/*" } },
      },
      { effect: "Allow", actions: ["ssm:GetParameter"], resources: [parameter] },
    ]),
  )
  expect(decrypt.effect).toBe("Allow")
  expect(decrypt.actions).toEqual(["kms:Decrypt"])
  expect(decrypt.resources).toEqual(["arn:${AWS::Partition}:kms:us-west-2:111111111111:key/*"])
  expect(Object.keys(decrypt.condition)).toEqual(["StringEquals"])
  expect(
    Object.entries(decrypt.condition.StringEquals).map(([key, value]) => [key, text(value)]),
  ).toEqual([
    ["kms:ViaService", "ssm.us-west-2.amazonaws.com"],
    ["kms:EncryptionContext:PARAMETER_ARN", parameter],
  ])
})

test("zip may only read, write and delete p/*", () => {
  const statements = statementsOf(zip)
  expect(statements).toHaveLength(2)
  expect(statements).toEqual(
    expect.arrayContaining([
      {
        effect: "Allow",
        actions: ["s3:AbortMultipartUpload", "s3:DeleteObject", "s3:GetObject", "s3:PutObject"],
        resources: [`\${${privateId}.Arn}/p/*`],
      },
      {
        effect: "Allow",
        actions: ["s3:ListBucket"],
        resources: [`\${${privateId}.Arn}`],
        condition: { StringLike: { "s3:prefix": "p/*" } },
      },
    ]),
  )
})

test("each function gets the settings its code reads", () => {
  const { id: keyId } = only("AWS::CloudFront::PublicKey")
  expect(unlock.properties.Environment.Variables).toEqual({
    PRIVATE_BUCKET: { Ref: privateId },
    SIGNING_KEY_PARAMETER: "/photos/client-signing-key",
    KEY_PAIR_ID: { Ref: keyId },
    SITE_ORIGIN: "https://photos.joneisen.me",
  })
  expect(zip.properties.Environment.Variables).toEqual({ PRIVATE_BUCKET: { Ref: privateId } })
})

test.each([
  ["unlock", unlock, 512],
  ["zip", zip, 1769],
])("%s runs on Node 22 with its own memory and a month of logs", (_name, { properties }, memory) => {
  expect(properties.Runtime).toBe("nodejs22.x")
  expect(properties.MemorySize).toBe(memory)
  const logGroup = template.findResources("AWS::Logs::LogGroup")[properties.LoggingConfig.LogGroup.Ref]
  expect(logGroup.Properties.RetentionInDays).toBe(30)
})

test("a failed zip is not retried automatically", () => {
  const { properties } = only("AWS::Lambda::EventInvokeConfig")
  expect(properties.FunctionName).toEqual({ Ref: zip.id })
  expect(properties.MaximumRetryAttempts).toBe(0)
})

test("synthesizing gives no warnings", () => {
  expect(Annotations.fromStack(stack).findWarning("*", Match.anyValue())).toEqual([])
})
