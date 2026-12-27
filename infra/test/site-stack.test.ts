import { Match } from "aws-cdk-lib/assertions"
import {
  behaviors,
  bucketId,
  buckets,
  certificateArn,
  distribution,
  originOf,
  template,
} from "./synth-site"

const siteId = bucketId("SiteBucket")
const photosId = bucketId("PhotosBucket")
const privateId = bucketId("PrivateBucket")

// What serves a behavior: a bucket's logical id, or "api".
const servedBy = (behavior: any) => {
  const { DomainName } = originOf(behavior)
  return DomainName["Fn::GetAtt"]?.[0] ?? "api"
}

test("all buckets block all public access and require TLS", () => {
  expect(Object.keys(buckets)).toHaveLength(3)
  for (const bucket of Object.values(buckets)) {
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    })
  }
  for (const id of [siteId, photosId, privateId]) {
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      Bucket: { Ref: id },
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    })
  }
})

describe.each([
  ["photos", photosId],
  ["private", privateId],
])("%s bucket", (_name, id) => {
  const bucket = buckets[id]

  test("is retained and versioned, and expires old versions after 30 days", () => {
    expect(bucket.DeletionPolicy).toBe("Retain")
    expect(bucket.UpdateReplacePolicy).toBe("Retain")
    expect(bucket.Properties.VersioningConfiguration).toEqual({ Status: "Enabled" })
    expect(bucket.Properties.LifecycleConfiguration.Rules).toContainEqual(
      expect.objectContaining({
        Status: "Enabled",
        NoncurrentVersionExpiration: { NoncurrentDays: 30 },
      }),
    )
  })

  test("aborts incomplete multipart uploads after 1 day", () => {
    expect(bucket.Properties.LifecycleConfiguration.Rules).toContainEqual(
      expect.objectContaining({
        Status: "Enabled",
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
      }),
    )
  })
})

test("the site bucket goes when the stack does", () => {
  expect(buckets[siteId].DeletionPolicy).toBe("Delete")
})

test("viewers are redirected to HTTPS on every behavior", () => {
  for (const behavior of [distribution.DefaultCacheBehavior, ...behaviors]) {
    expect(behavior.ViewerProtocolPolicy).toBe("redirect-to-https")
  }
})

test("distribution serves photos.joneisen.me with the given certificate", () => {
  expect(distribution.Aliases).toEqual(["photos.joneisen.me"])
  expect(distribution.ViewerCertificate.AcmCertificateArn).toBe(certificateArn)
  expect(distribution.DefaultRootObject).toBe("index.html")
})

test("behaviors are matched in this order, ending with the site", () => {
  expect(behaviors.map((b) => [b.PathPattern, servedBy(b)])).toEqual([
    ["/assets/*", siteId],
    ["/albums.json", photosId],
    ["/client/*", siteId],
    ["/api/*", "api"],
    ["/p/*/album.json", privateId],
    ["/p/*", privateId],
    ["/*/*", photosId],
  ])
  expect(servedBy(distribution.DefaultCacheBehavior)).toBe(siteId)
})

test("public behaviors cache and send the managed security headers, open to anyone", () => {
  const isPublic = (b: any) => ["/assets/*", "/albums.json", "/*/*"].includes(b.PathPattern)
  for (const behavior of [distribution.DefaultCacheBehavior, ...behaviors.filter(isPublic)]) {
    const { PathPattern, TargetOriginId, ...settings } = behavior
    expect(settings).toEqual({
      CachePolicyId: "658327ea-f89d-4fab-a63d-7e88639e58f6", // CachingOptimized
      ResponseHeadersPolicyId: "67f7725c-6f97-4210-82d7-5512b31e9d03", // SecurityHeadersPolicy
      Compress: true,
      ViewerProtocolPolicy: "redirect-to-https",
    })
  }
})

test("bucket origins are reached through origin access control", () => {
  template.resourceCountIs("AWS::CloudFront::OriginAccessControl", 3)
  const bucketOrigins = distribution.Origins.filter((origin: any) => origin.S3OriginConfig)
  expect(bucketOrigins).toHaveLength(3)
  for (const origin of bucketOrigins) expect(origin.OriginAccessControlId).toBeDefined()
})

// `cdk deploy` prints the outputs in a public log.
test("stack outputs name only the public buckets and the distribution", () => {
  expect(Object.keys(template.findOutputs("*")).sort()).toEqual([
    "DistributionDomain",
    "DistributionId",
    "PhotosBucketName",
    "SiteBucketName",
  ])
})
