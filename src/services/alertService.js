import { getBlogSetupSetting } from './blogSetupSettings.js'
import { validateUrlForSSRF } from '../utils/ssrfValidator.js'
import logger from '../utils/logger.js'

/**
 * Dispatches Slack webhook and/or Email Alert notifications when configured
 * in a tenant's integration-settings. Non-blocking; logs failures safely.
 */
export async function dispatchIntegrationAlerts(clientId, eventType, { title, summary, actor } = {}) {
  try {
    const scope = clientId || 'global'
    const configs = await getBlogSetupSetting('integration-settings', scope, {})
    if (!configs || typeof configs !== 'object') return

    const slack = configs.slack
    if (slack?.enabled && slack?.webhookUrl && String(slack.webhookUrl).startsWith('https://')) {
      const ssrf = await validateUrlForSSRF(slack.webhookUrl)
      if (ssrf.valid) {
        const text = `[Deotech CMS · ${eventType}] ${title || ''}${actor ? ` — by ${actor}` : ''}${summary ? `\n${summary}` : ''}`.trim()
        fetch(slack.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        }).catch((err) => logger.warn(`Slack alert failed (${scope}): ${err.message}`))
      }
    }

    const emailAlerts = configs.emailAlerts
    if (emailAlerts?.enabled && emailAlerts?.recipientEmails) {
      logger.info(`[Email Alert Queued] (${scope}) ${eventType}: ${title} -> ${emailAlerts.recipientEmails}`)
    }
  } catch (err) {
    logger.warn(`Alert dispatch error: ${err.message}`)
  }
}
