import { generateKeyPairSync } from "crypto"
import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import { SiteStack } from "../lib/site-stack"

export const certificateArn = "arn:aws:acm:us-east-1:111111111111:certificate/test"
export const clientPublicKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).publicKey

// Bundling is off because it is slow and these tests only read the template.
const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } })
export const stack = new SiteStack(app, "PhotosSite", {
  env: { account: "111111111111", region: "us-west-2" },
  certificateArn,
  clientPublicKey,
})
export const template = Template.fromStack(stack)

export const buckets = template.findResources("AWS::S3::Bucket")
export const bucketId = (part: string) => Object.keys(buckets).find((id) => id.includes(part))!

export const distribution = Object.values(template.findResources("AWS::CloudFront::Distribution"))[0]
  .Properties.DistributionConfig
export const behaviors: any[] = distribution.CacheBehaviors
export const originOf = (behavior: any) =>
  distribution.Origins.find((origin: any) => origin.Id === behavior.TargetOriginId)
