import { readConfig } from "../lib/config"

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
