#!/usr/bin/env node
import * as path from "path"
import * as cdk from "aws-cdk-lib"
import * as dotenv from "dotenv"
import { AccountStack } from "../lib/account-stack"
import { readClientPublicKey, readConfig } from "../lib/config"
import { SiteStack } from "../lib/site-stack"

// Variables already in the environment (CI) win over the file.
dotenv.config({ path: path.join(__dirname, "../../.env") })
const { accountId, certificateArn, alertEmail } = readConfig(process.env)
const clientPublicKey = readClientPublicKey(path.join(__dirname, "../client-signing-key.pub.pem"))

const app = new cdk.App()
// Naming the account makes CDK reject credentials for any other one.
const env = { account: accountId, region: "us-west-2" }

new SiteStack(app, "PhotosSite", { env, certificateArn, clientPublicKey })
// Hand-deployed; CI has no ALERT_EMAIL and so never sees this stack.
if (alertEmail) new AccountStack(app, "PhotosAccount", { env, alertEmail })
