import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import * as path from "path"
import { readClientPublicKey, readConfig } from "../lib/config"

const full = {
  AWS_ACCOUNT_ID: "111111111111",
  CERTIFICATE_ARN: "arn:aws:acm:us-east-1:111111111111:certificate/test",
}

test("readConfig names the missing variable", () => {
  expect(() => readConfig({})).toThrow(/AWS_ACCOUNT_ID/)
  expect(() => readConfig({ AWS_ACCOUNT_ID: full.AWS_ACCOUNT_ID })).toThrow(/CERTIFICATE_ARN/)
})

test("readConfig treats an empty value as missing", () => {
  // An unset GitHub repository variable expands to "".
  expect(() => readConfig({ ...full, AWS_ACCOUNT_ID: "" })).toThrow(/AWS_ACCOUNT_ID/)
  expect(readConfig({ ...full, ALERT_EMAIL: "" }).alertEmail).toBeUndefined()
})

test("readConfig returns the settings", () => {
  expect(readConfig({ ...full, ALERT_EMAIL: "a@example.com" })).toEqual({
    accountId: full.AWS_ACCOUNT_ID,
    certificateArn: full.CERTIFICATE_ARN,
    alertEmail: "a@example.com",
  })
})

describe("readClientPublicKey", () => {
  let folder: string
  beforeEach(() => { folder = mkdtempSync(path.join(tmpdir(), "client-key-")) })
  afterEach(() => rmSync(folder, { recursive: true }))

  test("returns the key", () => {
    const file = path.join(folder, "key.pem")
    writeFileSync(file, "the key\n")
    expect(readClientPublicKey(file)).toBe("the key\n")
  })

  test("says how to make a missing key", () => {
    expect(() => readClientPublicKey(path.join(folder, "key.pem"))).toThrow(
      "Run `npm run setup:client-key` and commit infra/client-signing-key.pub.pem",
    )
  })

  test("does not call a key missing when it could not be read", () => {
    expect(() => readClientPublicKey(folder)).toThrow(/EISDIR/)
  })
})
