import * as cdk from "aws-cdk-lib"
import { Match, Template } from "aws-cdk-lib/assertions"
import { SiteStack } from "../lib/site-stack"

const certificateArn = "arn:aws:acm:us-east-1:111111111111:certificate/test"
const template = Template.fromStack(
  new SiteStack(new cdk.App(), "PhotosSite", {
    env: { account: "111111111111", region: "us-west-2" },
    certificateArn,
  }),
)

const buckets = template.findResources("AWS::S3::Bucket")
const bucketId = (prefix: string) => Object.keys(buckets).find((id) => id.startsWith(prefix))!
const siteId = bucketId("SiteBucket")
const photosId = bucketId("PhotosBucket")

const distribution = Object.values(template.findResources("AWS::CloudFront::Distribution"))[0]
  .Properties.DistributionConfig
const behaviors: any[] = distribution.CacheBehaviors

// The bucket an origin id points at, read from the origin's regional domain name.
const originBucket = (originId: string) =>
  distribution.Origins.find((o: any) => o.Id === originId).DomainName["Fn::GetAtt"][0]

test("both buckets block all public access and require TLS", () => {
  expect(Object.keys(buckets)).toHaveLength(2)
  for (const bucket of Object.values(buckets)) {
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    })
  }
  for (const id of [siteId, photosId]) {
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

test("photos bucket is retained, versioned, and expires old versions after 30 days", () => {
  const photos = buckets[photosId]
  expect(photos.DeletionPolicy).toBe("Retain")
  expect(photos.UpdateReplacePolicy).toBe("Retain")
  expect(photos.Properties.VersioningConfiguration).toEqual({ Status: "Enabled" })
  expect(photos.Properties.LifecycleConfiguration.Rules).toContainEqual(
    expect.objectContaining({
      Status: "Enabled",
      NoncurrentVersionExpiration: { NoncurrentDays: 30 },
    }),
  )
  expect(buckets[siteId].DeletionPolicy).toBe("Delete")
})

test("photos bucket aborts incomplete multipart uploads after 1 day", () => {
  expect(buckets[photosId].Properties.LifecycleConfiguration.Rules).toContainEqual(
    expect.objectContaining({
      Status: "Enabled",
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
    }),
  )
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

test("behaviors are, in order: /assets/* → site, /albums.json → photos, /*/* → photos, default → site", () => {
  expect(behaviors.map((b) => b.PathPattern)).toEqual(["/assets/*", "/albums.json", "/*/*"])
  expect(behaviors.map((b) => originBucket(b.TargetOriginId))).toEqual([siteId, photosId, photosId])
  expect(originBucket(distribution.DefaultCacheBehavior.TargetOriginId)).toBe(siteId)
})

test("origins are reached through origin access control", () => {
  template.resourceCountIs("AWS::CloudFront::OriginAccessControl", 2)
  for (const origin of distribution.Origins) expect(origin.OriginAccessControlId).toBeDefined()
})

test("stack outputs name the buckets and distribution", () => {
  for (const name of ["SiteBucketName", "PhotosBucketName", "DistributionId", "DistributionDomain"]) {
    template.hasOutput(name, {})
  }
})
