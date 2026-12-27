import * as cdk from "aws-cdk-lib"
import * as acm from "aws-cdk-lib/aws-certificatemanager"
import * as cloudfront from "aws-cdk-lib/aws-cloudfront"
import * as origins from "aws-cdk-lib/aws-cloudfront-origins"
import * as s3 from "aws-cdk-lib/aws-s3"
import { Construct } from "constructs"
import { ClientAlbums } from "./client-albums"

const DOMAIN_NAME = "photos.joneisen.me"

export interface SiteStackProps extends cdk.StackProps {
  /** Must be in us-east-1, as CloudFront requires. */
  readonly certificateArn: string
  /** Checks the signed cookies that open private albums. */
  readonly clientPublicKey: string
}

export class SiteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SiteStackProps) {
    super(scope, id, props)

    const bucketDefaults = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
    }

    // Holds only build output, which a deploy can recreate.
    const siteBucket = new s3.Bucket(this, "SiteBucket", {
      ...bucketDefaults,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    })

    // For photos: outlives the stack, and keeps overwritten or deleted objects
    // long enough to get them back.
    const photoBucketProps: s3.BucketProps = {
      ...bucketDefaults,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      versioned: true,
      lifecycleRules: [
        {
          noncurrentVersionExpiration: cdk.Duration.days(30),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
    }
    const photosBucket = new s3.Bucket(this, "PhotosBucket", photoBucketProps)

    const behavior = (origin: cloudfront.IOrigin): cloudfront.BehaviorOptions => ({
      origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
    })
    const site = behavior(origins.S3BucketOrigin.withOriginAccessControl(siteBucket))
    const photos = behavior(origins.S3BucketOrigin.withOriginAccessControl(photosBucket))
    const clientAlbums = new ClientAlbums(this, "ClientAlbums", {
      publicKey: props.clientPublicKey,
      siteOrigin: `https://${DOMAIN_NAME}`,
      bucketProps: photoBucketProps,
      siteBehavior: site,
    })

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      domainNames: [DOMAIN_NAME],
      certificate: acm.Certificate.fromCertificateArn(this, "Certificate", props.certificateArn),
      defaultRootObject: "index.html",
      defaultBehavior: site,
      // Order matters: the first match wins. "/*/*" matches only paths with a
      // folder, so "/" and "/index.html" fall through to the site while every
      // image URL reaches the photos. Root files of the photos bucket, such as
      // exif-cache.json, are deliberately unreachable.
      additionalBehaviors: {
        "/assets/*": site,
        "/albums.json": photos,
        ...clientAlbums.behaviors,
        "/*/*": photos,
      },
    })
    clientAlbums.allowReadsBy(distribution)

    new cdk.CfnOutput(this, "SiteBucketName", { value: siteBucket.bucketName })
    new cdk.CfnOutput(this, "PhotosBucketName", { value: photosBucket.bucketName })
    new cdk.CfnOutput(this, "DistributionId", { value: distribution.distributionId })
    new cdk.CfnOutput(this, "DistributionDomain", { value: distribution.distributionDomainName })
  }
}
