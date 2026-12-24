import * as cdk from "aws-cdk-lib"
import { Template } from "aws-cdk-lib/assertions"
import { AccountStack } from "../lib/account-stack"

const template = Template.fromStack(
  new AccountStack(new cdk.App(), "PhotosAccount", {
    env: { account: "111111111111", region: "us-west-2" },
    alertEmail: "a@example.com",
  }),
)

const roles = template.findResources("AWS::IAM::Role")

// Every policy statement attached to the role with this name.
const statementsFor = (roleName: string): any[] => {
  const roleId = Object.keys(roles).find((id) => roles[id].Properties.RoleName === roleName)!
  return Object.values(template.findResources("AWS::IAM::Policy"))
    .filter((p) => p.Properties.Roles.some((r: any) => r.Ref === roleId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement)
}
const list = (value: unknown): any[] => [value].flat()

test("both roles trust only this repo's main branch", () => {
  expect(Object.values(roles).map((r) => r.Properties.RoleName).sort()).toEqual([
    "photos-infra-deploy",
    "photos-site-publish",
  ])
  for (const role of Object.values(roles)) {
    const statements = role.Properties.AssumeRolePolicyDocument.Statement
    expect(statements).toHaveLength(1)
    expect(statements[0].Action).toBe("sts:AssumeRoleWithWebIdentity")
    expect(statements[0].Condition).toEqual({
      StringEquals: {
        "token.actions.githubusercontent.com:sub": "repo:yanatan16/photos:ref:refs/heads/main",
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
      },
    })
  }
  template.hasResourceProperties("AWS::IAM::OIDCProvider", {
    Url: "https://token.actions.githubusercontent.com",
    ClientIdList: ["sts.amazonaws.com"],
  })
})

test("infra role may assume only the CDK deploy and file-publishing roles, and read the bootstrap version", () => {
  const statements = statementsFor("photos-infra-deploy")
  expect(statements.flatMap((s) => list(s.Action)).sort()).toEqual([
    "ssm:GetParameter",
    "sts:AssumeRole",
  ])
  const resources = (action: string) =>
    statements.filter((s) => list(s.Action).includes(action)).flatMap((s) => list(s.Resource))
  expect(resources("sts:AssumeRole").sort()).toEqual([
    "arn:aws:iam::111111111111:role/cdk-hnb659fds-deploy-role-111111111111-us-west-2",
    "arn:aws:iam::111111111111:role/cdk-hnb659fds-file-publishing-role-111111111111-us-west-2",
  ])
  expect(resources("ssm:GetParameter")).toEqual([
    "arn:aws:ssm:us-west-2:111111111111:parameter/cdk-bootstrap/hnb659fds/version",
  ])
})

test("publish role may write only photossite-sitebucket* and create invalidations; no statement names the photos bucket", () => {
  const statements = statementsFor("photos-site-publish")
  const granted = statements.flatMap((s) =>
    list(s.Action).flatMap((action) => list(s.Resource).map((resource) => `${action} ${resource}`)),
  )
  expect(granted.sort()).toEqual([
    "cloudfront:CreateInvalidation arn:aws:cloudfront::111111111111:distribution/*",
    "s3:ListBucket arn:aws:s3:::photossite-sitebucket*",
    "s3:PutObject arn:aws:s3:::photossite-sitebucket*/*",
  ])
  expect(JSON.stringify(template.toJSON())).not.toMatch(/photosbucket/i)
})

test("a $10 monthly budget emails the alert address", () => {
  template.hasResourceProperties("AWS::Budgets::Budget", {
    Budget: { BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: 10, Unit: "USD" } },
    NotificationsWithSubscribers: [
      {
        Notification: {
          NotificationType: "ACTUAL",
          ComparisonOperator: "GREATER_THAN",
          Threshold: 100,
          ThresholdType: "PERCENTAGE",
        },
        Subscribers: [{ SubscriptionType: "EMAIL", Address: "a@example.com" }],
      },
    ],
  })
  template.hasOutput("InfraRoleArn", {})
  template.hasOutput("PublishRoleArn", {})
})
