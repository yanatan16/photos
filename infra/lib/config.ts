export interface Config {
  accountId: string
  certificateArn: string
  alertEmail?: string
}

/** Settings that must not be committed: they come from `.env` or GitHub repository variables. */
export const readConfig = (env: NodeJS.ProcessEnv): Config => {
  // An unset GitHub variable arrives as "", so empty counts as missing.
  const required = (name: string) => {
    const value = env[name]
    if (!value) throw new Error(`${name} is not set`)
    return value
  }
  return {
    accountId: required("AWS_ACCOUNT_ID"),
    certificateArn: required("CERTIFICATE_ARN"),
    alertEmail: env.ALERT_EMAIL || undefined,
  }
}
