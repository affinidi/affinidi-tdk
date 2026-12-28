require('dotenv').config({ path: '../../.env' })

import { expect } from 'chai'
import { AuthProvider } from '@affinidi-tdk/auth-provider'
import { EnvironmentUtils, Environment } from '@affinidi-tdk/common'

import { WalletApi } from '@affinidi-tdk/wallets-client'
import { DefaultApi } from '@affinidi-tdk/credential-verification-client'

import { ClientsConfigurationService } from './clients-configuration-service'
export { ClientsConfigurationService }

const missingVariables = new Set()
const required = (name: string) => {
  missingVariables.add(name)
  return ''
}

const isProd = EnvironmentUtils.fetchEnvironment() === Environment.PRODUCTION

// A project holds at most 10 wallets, and suites run against it at the same time.
const WALLETS_LIMIT = 10
const STALE_WALLET_MS = 30 * 60 * 1000
const SLOT_WAIT_MS = 60 * 1000
const SLOT_POLL_MS = 10 * 1000

const {
  TOKEN_ID: tokenIdProd = isProd ? required('TOKEN_ID') : '',
  PRIVATE_KEY: privateKeyProd = isProd ? required('PRIVATE_KEY') : '',
  PROJECT_ID: projectIdProd = isProd ? required('PROJECT_ID') : '',
  // fixtures
  VERIFIABLE_CREDENTIAL: verifiableCredential = required(
    'VERIFIABLE_CREDENTIAL',
  ),
  VERIFIABLE_PRESENTATION: verifiablePresentation = required(
    'VERIFIABLE_PRESENTATION',
  ),
  CREDENTIAL_ISSUANCE_DATA: credentialIssuanceData = required(
    'CREDENTIAL_ISSUANCE_DATA',
  ),
  UNSIGNED_CREDENTIAL_PARAMS: unsignedCredentialParams = required(
    'UNSIGNED_CREDENTIAL_PARAMS',
  ),
  CREDENTIAL_ISSUANCE_CONFIGURATION: credentialIssuanceConfiguration = required(
    'CREDENTIAL_ISSUANCE_CONFIGURATION',
  ),

  // v2 fixtures - universal credential template for JWT, LDP, and SD-JWT
  UNSIGNED_CREDENTIAL_V2: unsignedCredentialV2 = required(
    'UNSIGNED_CREDENTIAL_V2',
  ),
  DISCLOSURE_FRAME_V2: disclosureFrameV2 = required('DISCLOSURE_FRAME_V2'),
  JWT_CREDENTIAL_V2: jwtCredentialV2 = required('JWT_CREDENTIAL_V2'),

  IOTA_CONFIGURATION: iotaConfiguration = required('IOTA_CONFIGURATION'),
  IOTA_PRESENTATION_SUBMISSION: iotaPresentationSubmission = required(
    'IOTA_PRESENTATION_SUBMISSION',
  ),
  IOTA_PRESENTATION_DEFINITION: iotaPresentationDefinition = required(
    'IOTA_PRESENTATION_DEFINITION',
  ),
  // secrets for internal testing
  DEV_TOKEN_ID: tokenIdDev = isProd ? required('DEV_TOKEN_ID') : '',
  DEV_PRIVATE_KEY: privateKeyDev = isProd ? required('DEV_PRIVATE_KEY') : '',
  DEV_PROJECT_ID: projectIdDev = isProd ? required('DEV_PROJECT_ID') : '',
} = process.env

const tokenId = isProd ? tokenIdProd : tokenIdDev
const privateKey = isProd ? privateKeyProd : privateKeyDev
const projectId = isProd ? projectIdProd : projectIdDev

const keyId = (isProd ? process.env.KEY_ID : process.env.DEV_KEY_ID) || ''
const passphrase = (isProd ? process.env.PASSPHRASE : process.env.DEV_PASSPHRASE) || ''

if (missingVariables.size > 0) {
  throw new Error(`.env has missingVariables: ${Array.from(missingVariables).join(', ')}`)
}

const authProvider = new AuthProvider({
  keyId,
  tokenId,
  passphrase,
  privateKey,
  projectId,
})

const apiKey = authProvider.fetchProjectScopedToken.bind(authProvider)
const apiGatewayUrl = EnvironmentUtils.fetchApiGwUrl()

export {
  authProvider,
  isProd,
  apiGatewayUrl,
  apiKey,
  tokenId,
  verifiableCredential,
  verifiablePresentation,
  credentialIssuanceData,
  projectId,
  iotaConfiguration,
  iotaPresentationSubmission,
  iotaPresentationDefinition,
  unsignedCredentialParams,
  credentialIssuanceConfiguration,
  // v2 exports
  unsignedCredentialV2,
  disclosureFrameV2,
  jwtCredentialV2,
}

export const createWallet = async () => {
  await checkWalletsLimitExceeded()

  const configuration = ClientsConfigurationService.getWalletsClientConfiguration()
  const api = new WalletApi(configuration)

  const { data } = await api.createWallet()
  expect(data).to.have.a.property('wallet')

  return data.wallet
}

const getIssuanceConfigWalletId = async (): Promise<string | undefined> => {
  try {
    const cisConfig = ClientsConfigurationService.getCredentialIssuanceClientConfiguration()
    const { ConfigurationApi } = await import('@affinidi-tdk/credential-issuance-client')
    const configList = await new ConfigurationApi(cisConfig).getIssuanceConfigList()
    return configList.data?.configurations?.[0]?.issuerWalletId
  } catch (error) {
    // If we can't get the config, proceed without protection
    return undefined
  }
}

// Creation time in ms; a wallet without one counts as new
const createdMs = (wallet: { createdAt?: string }) => {
  const created = Date.parse(wallet.createdAt ?? '')
  return Number.isNaN(created) ? Date.now() : created
}

// Frees a wallet slot without deleting wallets a concurrent run may be using: deletes wallets older
// than STALE_WALLET_MS; if the project is still full, waits for a slot, then deletes the oldest wallet.
// The issuance configuration's wallet is never deleted.
export const checkWalletsLimitExceeded = async () => {
  const configuration = ClientsConfigurationService.getWalletsClientConfiguration()
  const api = new WalletApi(configuration)
  const protectedWalletId = await getIssuanceConfigWalletId()
  const deadline = Date.now() + SLOT_WAIT_MS

  for (;;) {
    const { data } = await api.listWallets()
    expect(data).to.have.a.property('wallets')
    expect(data.wallets).to.be.an('array')
    const wallets = data.wallets ?? []

    const byAge = wallets
      .filter((wallet) => wallet.id !== protectedWalletId)
      .sort((a, b) => createdMs(a) - createdMs(b))
    let doomed = byAge.filter((wallet) => Date.now() - createdMs(wallet) > STALE_WALLET_MS)
    if (doomed.length === 0 && wallets.length >= WALLETS_LIMIT && Date.now() >= deadline) {
      doomed = byAge.slice(0, 1)
    }

    console.log(`Wallets in project: ${wallets.length}, deleting: ${doomed.length}`)
    await Promise.all(
      doomed.map((wallet) =>
        api.deleteWallet(wallet.id as string).catch((error) => {
          // 404: a concurrent run deleted it first
          if (error?.response?.status !== 404) throw error
        }),
      ),
    )

    if (wallets.length - doomed.length < WALLETS_LIMIT) return
    await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS))
  }
}

export const deleteWallet = async (walletId: string) => {
  const configuration = ClientsConfigurationService.getWalletsClientConfiguration()

  const api = new WalletApi(configuration)

  const { status } = await api.deleteWallet(walletId)
  expect(status).to.eql(204)
}

export const getWalletById = async (walletId: string) => {
  const configuration = ClientsConfigurationService.getWalletsClientConfiguration()
  const api = new WalletApi(configuration)

  const { data } = await api.getWallet(walletId)
  return data
}

export const ensureConfigWalletExists = async (configurationId: string) => {
  const { ConfigurationApi } = await import('@affinidi-tdk/credential-issuance-client')
  const cisConfig = ClientsConfigurationService.getCredentialIssuanceClientConfiguration()
  const configApi = new ConfigurationApi(cisConfig)
  
  const config = await configApi.getIssuanceConfigById(configurationId)
  const issuerWalletId = config.data.issuerWalletId
  
  if (issuerWalletId) {
    try {
      await getWalletById(issuerWalletId)
    } catch (error: any) {
      if (error.status === 404 || error.response?.status === 404) {
        const newWallet = await createWallet()
        await configApi.updateIssuanceConfigById(configurationId, { issuerWalletId: newWallet?.id })
      } else {
        throw error
      }
    }
  }
}

export const isCredentialValid = async (credential) => {
  const configuration = ClientsConfigurationService.getCredentialVerificationClientConfiguration()

  const api = new DefaultApi(configuration)

  const credentials = { verifiableCredentials: [ credential ] }
  const { data } = await api.verifyCredentials(credentials)

  return data.isValid
}

export const extractRevocationStatusId = (url: string) => {
  try {
    const urlObj = new URL(url)
    const segments = urlObj.pathname.split('/')

    return segments[segments.length - 1] || null
  } catch {
    return null // In case the input is not a valid URL
  }
}

export const replaceBaseDomain = (originalBasePath: string, newDomain: string): string => {
    const originalUrl = new URL(originalBasePath)
    const newDomainUrl = new URL(newDomain)

    newDomainUrl.pathname = originalUrl.pathname
    newDomainUrl.search = originalUrl.search
    newDomainUrl.hash = originalUrl.hash

    return newDomainUrl.toString()
}
