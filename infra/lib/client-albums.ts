import * as path from "path"
import * as cdk from "aws-cdk-lib"
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2"
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations"
import * as cloudfront from "aws-cdk-lib/aws-cloudfront"
import * as origins from "aws-cdk-lib/aws-cloudfront-origins"
import * as iam from "aws-cdk-lib/aws-iam"
import * as lambda from "aws-cdk-lib/aws-lambda"
import { NodejsFunction, NodejsFunctionProps } from "aws-cdk-lib/aws-lambda-nodejs"
import * as logs from "aws-cdk-lib/aws-logs"
import * as s3 from "aws-cdk-lib/aws-s3"
import { Construct } from "constructs"

const INFRA_DIR = path.join(__dirname, "..")
/** Created by `npm run setup:client-key`, never by CDK, which would put it in the template. */
const SIGNING_KEY_PARAMETER = "/photos/client-signing-key"

export interface ClientAlbumsProps {
  /** Checks the cookies that open an album. Its private half is in SSM. */
  readonly publicKey: string
  /** The site's address, with no slash at the end. */
  readonly siteOrigin: string
  readonly bucketProps: s3.BucketProps
  /** How the site itself is served, which the other behaviors start from. */
  readonly siteBehavior: cloudfront.BehaviorOptions
}

/** Private albums for clients: their storage, the password check and the zip builder. */
export class ClientAlbums extends Construct {
  /** In the order they must be matched, and before any behavior that covers them. */
  readonly behaviors: Record<string, cloudfront.BehaviorOptions>
  private readonly bucket: s3.Bucket

  constructor(scope: Construct, id: string, props: ClientAlbumsProps) {
    super(scope, id)

    this.bucket = new s3.Bucket(this, "PrivateBucket", props.bucketProps)
    // CloudFront does not let a public key's content change in place, so a new
    // signing key needs a new construct id here. With the same id the deploy fails.
    const publicKey = new cloudfront.PublicKey(this, "PublicKey", { encodedKey: props.publicKey })
    const unlock = this.createUnlock(publicKey, props.siteOrigin)
    this.createZip()

    const privateFiles: cloudfront.BehaviorOptions = {
      ...props.siteBehavior,
      // Given the bucket itself, CDK would let CloudFront read all of it. An
      // imported one it leaves alone; allowReadsBy grants what is needed.
      origin: origins.S3BucketOrigin.withOriginAccessControl(
        s3.Bucket.fromBucketAttributes(this, "PrivateBucketOrigin", {
          bucketArn: this.bucket.bucketArn,
          bucketRegionalDomainName: this.bucket.bucketRegionalDomainName,
        }),
      ),
      responseHeadersPolicy: this.createHeaders("PrivateHeaders"),
      trustedKeyGroups: [new cloudfront.KeyGroup(this, "KeyGroup", { items: [publicKey] })],
    }

    this.behaviors = {
      "/client/*": {
        ...props.siteBehavior,
        responseHeadersPolicy: privateFiles.responseHeadersPolicy,
        functionAssociations: [
          {
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            function: this.createClientPageFunction(),
          },
        ],
      },
      "/api/*": {
        ...props.siteBehavior,
        origin: this.createApiOrigin(unlock),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // API Gateway answers only to its own host name.
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
      "/p/*/album.json": {
        ...privateFiles,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        responseHeadersPolicy: this.createHeaders("AlbumHeaders", [
          { header: "Cache-Control", value: "no-store", override: true },
        ]),
      },
      "/p/*": privateFiles,
    }
  }

  /** Separate from the constructor because the distribution is made from the behaviors. */
  allowReadsBy(distribution: cloudfront.Distribution) {
    this.bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal("cloudfront.amazonaws.com")],
        actions: ["s3:GetObject"],
        // Never access/*, which holds the password hashes.
        resources: [this.bucket.arnForObjects("p/*")],
        conditions: { StringEquals: { "AWS:SourceArn": distribution.distributionArn } },
      }),
    )
    // The warning says to do what was just done.
    cdk.Annotations.of(distribution).acknowledgeWarning(
      "@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac",
    )
  }

  private createUnlock(publicKey: cloudfront.PublicKey, siteOrigin: string) {
    const stack = cdk.Stack.of(this)
    const unlock = this.createFunction("Unlock", {
      entry: path.join(INFRA_DIR, "lambda/unlock.mjs"),
      memorySize: 512,
      timeout: cdk.Duration.seconds(10),
      environment: {
        PRIVATE_BUCKET: this.bucket.bucketName,
        SIGNING_KEY_PARAMETER,
        KEY_PAIR_ID: publicKey.publicKeyId,
        SITE_ORIGIN: siteOrigin,
      },
    })
    this.allowObjects(unlock, "access/*", ["s3:GetObject"])

    const parameterArn = stack.formatArn({
      service: "ssm",
      resource: "parameter",
      resourceName: SIGNING_KEY_PARAMETER.slice(1),
    })
    unlock.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["ssm:GetParameter"], resources: [parameterArn] }),
    )
    // The parameter is encrypted with the account's own SSM key, whose id is not
    // known here. The conditions leave this parameter as all it can decrypt.
    unlock.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: [stack.formatArn({ service: "kms", resource: "key", resourceName: "*" })],
        conditions: {
          StringEquals: {
            "kms:ViaService": `ssm.${stack.region}.amazonaws.com`,
            "kms:EncryptionContext:PARAMETER_ARN": parameterArn,
          },
        },
      }),
    )
    return unlock
  }

  private createZip() {
    const zip = this.createFunction("Zip", {
      entry: path.join(INFRA_DIR, "lambda/zip.mjs"),
      // The least memory that comes with a whole CPU.
      memorySize: 1769,
      timeout: cdk.Duration.minutes(15),
      // It records its own failures, for the admin to show with a retry.
      retryAttempts: 0,
      environment: { PRIVATE_BUCKET: this.bucket.bucketName },
    })
    this.allowObjects(zip, "p/*", [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:AbortMultipartUpload",
    ])
  }

  private createFunction(id: string, props: NodejsFunctionProps) {
    return new NodejsFunction(this, id, {
      runtime: lambda.Runtime.NODEJS_22_X,
      projectRoot: INFRA_DIR,
      depsLockFilePath: path.join(INFRA_DIR, "package-lock.json"),
      // Includes the AWS SDK, so that it is the version the tests ran with.
      bundling: { externalModules: [] },
      logGroup: new logs.LogGroup(this, `${id}Logs`, {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      ...props,
    })
  }

  private allowObjects(fn: lambda.Function, keys: string, actions: string[]) {
    fn.addToRolePolicy(
      new iam.PolicyStatement({ actions, resources: [this.bucket.arnForObjects(keys)] }),
    )
    // Also what makes S3 say that an object is missing, rather than deny access:
    // for a GetObject of a missing key, it checks this with the key as the prefix.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [this.bucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": keys } },
      }),
    )
  }

  private createApiOrigin(unlock: lambda.Function) {
    const api = new apigwv2.HttpApi(this, "Api", { createDefaultStage: false })
    api.addRoutes({
      path: "/api/unlock",
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration("UnlockIntegration", unlock),
    })
    // The stage HttpApi makes by itself cannot be throttled.
    new apigwv2.HttpStage(this, "ApiStage", {
      httpApi: api,
      stageName: "$default",
      autoDeploy: true,
      throttle: { rateLimit: 5, burstLimit: 10 },
    })
    const { region, urlSuffix } = cdk.Stack.of(this)
    return new origins.HttpOrigin(`${api.apiId}.execute-api.${region}.${urlSuffix}`)
  }

  /** One page serves every album: it reads the id from the address. */
  private createClientPageFunction() {
    return new cloudfront.Function(this, "ClientPage", {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(`function handler(event) {
  event.request.uri = "/client.html"
  return event.request
}`),
    })
  }

  /** The managed security headers, but giving nothing away to search engines or other sites. */
  private createHeaders(id: string, extraHeaders: cloudfront.ResponseCustomHeader[] = []) {
    return new cloudfront.ResponseHeadersPolicy(this, id, {
      customHeadersBehavior: {
        customHeaders: [{ header: "X-Robots-Tag", value: "noindex", override: true }, ...extraHeaders],
      },
      securityHeadersBehavior: {
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: cdk.Duration.days(365),
          override: false,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: false },
        xssProtection: { protection: true, modeBlock: true, override: false },
      },
    })
  }
}
