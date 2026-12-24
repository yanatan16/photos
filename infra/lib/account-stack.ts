import * as cdk from "aws-cdk-lib"
import * as budgets from "aws-cdk-lib/aws-budgets"
import * as iam from "aws-cdk-lib/aws-iam"
import { Construct } from "constructs"

const REPO = "yanatan16/photos"
const GITHUB_HOST = "token.actions.githubusercontent.com"
/** The default qualifier of `cdk bootstrap`. */
const CDK_QUALIFIER = "hnb659fds"

export interface AccountStackProps extends cdk.StackProps {
  readonly alertEmail: string
}

/**
 * What CI needs before it can deploy anything, plus the budget alert. Deployed by
 * hand: CI does not deploy this stack. That does not limit CI, though. The CDK
 * bootstrap roles it can reach deploy with administrator rights, so a push to
 * `main` is effectively admin of the account.
 */
export class AccountStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AccountStackProps) {
    super(scope, id, props)

    const provider = new iam.OidcProviderNative(this, "GithubOidc", {
      url: `https://${GITHUB_HOST}`,
      clientIds: ["sts.amazonaws.com"],
    })

    // Only workflow runs on main: pull requests get no AWS access.
    const githubRole = (id: string, roleName: string) =>
      new iam.Role(this, id, {
        roleName,
        assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
          StringEquals: {
            [`${GITHUB_HOST}:sub`]: `repo:${REPO}:ref:refs/heads/main`,
            [`${GITHUB_HOST}:aud`]: "sts.amazonaws.com",
          },
        }),
      })

    // `cdk deploy` works through the bootstrap roles; this role only reaches them.
    const infraRole = githubRole("InfraRole", "photos-infra-deploy")
    infraRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: ["deploy-role", "file-publishing-role"].map(
          (name) =>
            `arn:aws:iam::${this.account}:role/cdk-${CDK_QUALIFIER}-${name}-${this.account}-${this.region}`,
        ),
      }),
    )
    infraRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [
          `arn:aws:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`,
        ],
      }),
    )

    // The site bucket's name is generated from the PhotosSite stack and construct
    // ids. The photos bucket is deliberately out of this role's reach.
    const siteBucketArn = "arn:aws:s3:::photossite-sitebucket*"
    const publishRole = githubRole("PublishRole", "photos-site-publish")
    publishRole.addToPolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [siteBucketArn] }),
    )
    // No delete: old assets stay so that open tabs keep working.
    publishRole.addToPolicy(
      new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [`${siteBucketArn}/*`] }),
    )
    // The distribution id belongs to a stack deployed after this one.
    publishRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront:CreateInvalidation"],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/*`],
      }),
    )

    new budgets.CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: 10, unit: "USD" },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: "ACTUAL",
            comparisonOperator: "GREATER_THAN",
            threshold: 100,
            thresholdType: "PERCENTAGE",
          },
          subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail }],
        },
      ],
    })

    new cdk.CfnOutput(this, "InfraRoleArn", { value: infraRole.roleArn })
    new cdk.CfnOutput(this, "PublishRoleArn", { value: publishRole.roleArn })
  }
}
