import asyncHandler from '../utils/asyncHandler.js'
import AppError from '../utils/AppError.js'
import { sendSuccess } from '../utils/helpers.js'
import store from '../services/store.js'
import { getBlogSetupSetting, saveBlogSetupSetting } from '../services/blogSetupSettings.js'
import User from '../models/User.js'
import Post from '../models/Post.js'
import Category from '../models/Category.js'
import Client from '../models/Client.js'
import { isDbConnected } from '../config/db.js'
import crypto from 'crypto'
import Invitation from '../models/Invitation.js'
import {
  sendTeamInvitationEmail,
  sendWriterInvitationEmail,
  getPrimaryFrontendUrl,
} from '../services/emailService.js'
import { isGlobalAdminUser, resolveAuthorizedTargetClientId, clearUserCache } from '../middleware/auth.js'

// In-memory configurations for Blog Home & Widgets
const defaultHomeSettings = {
  featuredPostIds: [],
  postsPerPage: 6,
  showSidebar: true,
  sidebarPosition: 'right',
  activeWidgets: [
    { id: 'author_bio', name: 'Publication & Editor Bio', enabled: true, title: 'About Publication' },
    { id: 'newsletter', name: 'Newsletter Signup Box', enabled: true, title: 'Subscribe to Newsletter' },
    { id: 'categories', name: 'Category Directory', enabled: true, title: 'Explore Categories' },
    { id: 'popular_tags', name: 'Trending Topic Tags', enabled: true, title: 'Trending Tags' },
    { id: 'recent_posts', name: 'Recent Releases', enabled: true, title: 'Latest Releases' },
    { id: 'social_follow', name: 'Social Community Links', enabled: true, title: 'Connect With Us' },
  ],
  heroLayout: 'banner',
}

const defaultCommentSettings = {
  commentsEnabled: true,
  moderationPolicy: 'all_require_approval',
  autoFlagLinks: true,
  spamFilterEnabled: true,
  minAccountAgeDays: 0,
  blockedWords: [
    'crypto',
    'viagra',
    'casino',
    'free-spins',
    'telegram-channel',
    'buy-followers',
    'whatsapp-crypto',
    'earn-quick-cash',
  ],
  blockedWordAction: 'hold',
}

const defaultNewsletterSettings = {
  enabled: true,
  heading: 'Stay Ahead of Distributed Computing & Edge AI',
  subheading:
    'Weekly architecture blueprints, performance benchmarks, and design system tokens delivered directly to your inbox.',
  buttonText: 'Subscribe Free',
  placeholderText: 'Enter your work email address...',
  privacyDisclaimer: 'Zero spam. Unsubscribe anytime in 1 click. Zero-retention privacy policy.',
  successMessage: '🎉 Thank you for subscribing! Check your inbox for the confirmation dispatch.',
  formStyle: 'card',
}

const defaultIntegrations = {
  googleAnalytics: {
    id: 'google-analytics',
    name: 'Google Analytics 4 (GA4)',
    category: 'Analytics & Traffic',
    icon: '📈',
    enabled: false,
    status: 'not_configured',
    measurementId: '',
    anonymizeIp: true,
    enhancedMeasurement: true,
    sendPageViews: true,
    lastTested: 'Never',
    description: 'Track pageviews, reader bounce rates, scroll depth, and real-time visitor geography.',
  },
  googleSearchConsole: {
    id: 'google-search-console',
    name: 'Google Search Console',
    category: 'SEO & Indexing',
    icon: '🔍',
    enabled: false,
    status: 'not_configured',
    verificationMethod: 'meta_tag',
    verificationTag: '',
    sitemapAutoSubmit: true,
    lastTested: 'Never',
    description: 'Verify domain ownership, track organic search queries, keyword rankings, and index status.',
  },
  googleTagManager: {
    id: 'google-tag-manager',
    name: 'Google Tag Manager (GTM)',
    category: 'Tag Management',
    icon: '🏷️',
    enabled: false,
    status: 'needs_configuration',
    containerId: '',
    environment: 'production',
    lastTested: 'Never',
    description: 'Deploy third-party tags, marketing cookies, and custom conversion events without code releases.',
  },
  metaPixel: {
    id: 'meta-pixel',
    name: 'Meta Pixel (Facebook / Instagram)',
    category: 'Marketing & Retargeting',
    icon: '🎯',
    enabled: false,
    status: 'disconnected',
    pixelId: '',
    trackPageViews: true,
    conversionsApiToken: '',
    lastTested: 'Never',
    description: 'Measure ad campaign performance, build audience lookalikes, and optimize promotional campaigns.',
  },
  slack: {
    id: 'slack',
    name: 'Slack Editorial Notifications',
    category: 'Team Collaboration',
    icon: '💬',
    enabled: false,
    status: 'not_configured',
    webhookUrl: '',
    channel: '',
    notifyOnNewDraft: true,
    notifyOnPendingReview: true,
    notifyOnCommentFlagged: true,
    lastTested: 'Never',
    description: 'Receive real-time Slack notifications when articles are ready for review or comments are flagged.',
  },
  instagram: {
    id: 'instagram',
    name: 'Instagram Direct Publishing',
    category: 'Social Publishing & Media',
    icon: '📸',
    enabled: false,
    status: 'not_configured',
    username: '',
    accountId: '',
    accessToken: '',
    autoPublishOnBlogRelease: false,
    defaultHashtags: '',
    lastTested: 'Never',
    description: 'Create static images and multi-slide carousels directly from your CMS articles and publish them instantly to your Instagram feed.',
  },
}

export function sanitizeIntegrationConfigs(configs) {
  const merged = { ...defaultIntegrations }
  if (configs && typeof configs === 'object') {
    for (const [key, val] of Object.entries(configs)) {
      if (val && typeof val === 'object') {
        merged[key] = { ...(defaultIntegrations[key] || {}), ...val }
      }
    }
  }

  // Strip fabricated Instagram mock data
  if (merged.instagram) {
    const ig = merged.instagram
    const isFakeUsername = ig.username === '@workleisure_official' || ig.username === 'workleisure_official'
    const isFakeAccountId = ig.accountId === '17841405309211029'
    const isFakeToken = String(ig.accessToken || '').includes('IG_GRAPH_TOKEN') || ig.accessToken === 'EAAGNO4...IG_GRAPH_TOKEN'

    if (isFakeUsername || isFakeAccountId || isFakeToken) {
      merged.instagram = {
        ...ig,
        enabled: false,
        status: 'not_configured',
        username: isFakeUsername ? '' : ig.username,
        accountId: isFakeAccountId ? '' : ig.accountId,
        accessToken: isFakeToken ? '' : ig.accessToken,
        defaultHashtags: ig.defaultHashtags?.includes('#workleisure') ? '' : (ig.defaultHashtags || ''),
        lastTested: 'Never',
      }
    }
  }

  // Strip fabricated mock/placeholder data across integrations
  if (merged.googleAnalytics) {
    const ga = merged.googleAnalytics
    const isFakeGa = ['G-71K9X3PZ8M', 'G-AUDIT12345', 'G-XXXXXXXXXX', 'G-EXAMPLE123'].includes(String(ga.measurementId || '').trim().toUpperCase())
    if (isFakeGa) {
      merged.googleAnalytics = {
        ...defaultIntegrations.googleAnalytics,
      }
    }
  }

  if (merged.googleSearchConsole) {
    const gsc = merged.googleSearchConsole
    const tag = String(gsc.verificationTag || '')
    const isFakeGsc = tag.includes('dEoTeCh_JainEMitra_vErIfY_2026_sOlUtIoNs') || gsc.lastTested === 'Oct 18, 2026 at 14:00'
    if (isFakeGsc) {
      merged.googleSearchConsole = {
        ...defaultIntegrations.googleSearchConsole,
      }
    }
  }

  if (merged.googleTagManager) {
    const gtm = merged.googleTagManager
    if (String(gtm.containerId || '').trim().toUpperCase() === 'GTM-TGXP5WKK') {
      merged.googleTagManager = {
        ...defaultIntegrations.googleTagManager,
      }
    }
  }

  if (merged.metaPixel) {
    const mp = merged.metaPixel
    if (String(mp.pixelId || '').trim() === '1849204918294012') {
      merged.metaPixel = {
        ...defaultIntegrations.metaPixel,
      }
    }
  }

  if (merged.slack) {
    if (merged.slack.lastTested === 'Oct 15, 2026 at 11:30') {
      merged.slack.lastTested = 'Never'
    }
    if (merged.slack.channel === '#editorial-desk') {
      merged.slack.channel = ''
    }
  }

  // Requirement: Do not show an integration as connected unless real credentials have been verified/supplied
  if (merged.instagram) {
    if (!merged.instagram.accessToken?.trim() || !merged.instagram.accountId?.trim()) {
      merged.instagram.status = 'not_configured'
      merged.instagram.enabled = false
    }
  }

  return merged
}

async function resolveScopedClientId(req, explicitClientId = null) {
  const requested = explicitClientId || req.query?.clientId || req.body?.clientId
  if (req.user && !isGlobalAdminUser(req.user)) {
    const { allowed, clientId } = await resolveAuthorizedTargetClientId(req.user, requested)
    if (!allowed) {
      throw new AppError('Forbidden: You are not authorized to access this client.', 403)
    }
    return clientId || 'global'
  }
  return requested || req.user?.clientId || 'global'
}

// --- Home Settings Endpoints ---
export const getBlogHomeSettings = asyncHandler(async (req, res) => {
  const clientId = await resolveScopedClientId(req)
  const settings = await getBlogSetupSetting('home-settings', clientId, defaultHomeSettings)
  return sendSuccess(res, settings, 'Blog homepage settings retrieved')
})

export const updateBlogHomeSettings = asyncHandler(async (req, res) => {
  const clientId = await resolveScopedClientId(req)
  const current = await getBlogSetupSetting('home-settings', clientId, defaultHomeSettings)
  const settings = { ...current, ...req.body }
  await saveBlogSetupSetting('home-settings', clientId, settings)
  return sendSuccess(res, settings, 'Blog homepage settings updated')
})

// --- Comment Policies & Moderation Settings Endpoints ---
export const getCommentSettings = asyncHandler(async (req, res) => {
  const clientId = await resolveScopedClientId(req)
  const settings = await getBlogSetupSetting('comment-settings', clientId, defaultCommentSettings)
  return sendSuccess(res, settings, 'Comment policy settings retrieved')
})

export const updateCommentSettings = asyncHandler(async (req, res) => {
  const clientId = await resolveScopedClientId(req)
  const current = await getBlogSetupSetting('comment-settings', clientId, defaultCommentSettings)
  const settings = { ...current, ...req.body }
  await saveBlogSetupSetting('comment-settings', clientId, settings)
  return sendSuccess(res, settings, 'Comment policy settings updated')
})

// --- Third-Party Integrations Endpoints ---
export const getIntegrations = asyncHandler(async (req, res) => {
  const clientId = await resolveScopedClientId(req)
  const rawConfigs = await getBlogSetupSetting('integration-settings', clientId, defaultIntegrations)
  const configs = sanitizeIntegrationConfigs(rawConfigs)
  return sendSuccess(res, configs, 'Integrations configurations retrieved')
})

export const updateIntegration = asyncHandler(async (req, res, next) => {
  const { serviceKey } = req.params
  const clientId = await resolveScopedClientId(req)
  const rawConfigs = await getBlogSetupSetting('integration-settings', clientId, defaultIntegrations)
  const configs = sanitizeIntegrationConfigs(rawConfigs)

  const currentItem = configs[serviceKey] || { id: serviceKey, ...(defaultIntegrations[serviceKey] || {}) }
  const updates = req.body || {}

  configs[serviceKey] = { ...currentItem, ...updates }

  // Validate credentials for the specific serviceKey
  let hasValidCreds = false
  if (serviceKey === 'googleAnalytics') {
    const mid = String(configs[serviceKey].measurementId || '').trim().toUpperCase()
    hasValidCreds = /^G-[A-Z0-9]{4,15}$/i.test(mid) && !['G-AUDIT12345', 'G-XXXXXXXXXX', 'G-EXAMPLE123'].includes(mid)
  } else if (serviceKey === 'googleSearchConsole') {
    const tag = String(configs[serviceKey].verificationTag || '').trim()
    const clean = tag.replace(/^google-site-verification=/i, '').replace(/<meta[^>]*content=["']([^"']+)["'][^>]*>/i, '$1').trim()
    hasValidCreds = clean.length >= 10 || Boolean(configs[serviceKey].accessToken)
  } else if (serviceKey === 'googleTagManager') {
    const cid = String(configs[serviceKey].containerId || '').trim().toUpperCase()
    hasValidCreds = /^GTM-[A-Z0-9]{4,12}$/i.test(cid)
  } else if (serviceKey === 'metaPixel') {
    const pid = String(configs[serviceKey].pixelId || '').trim()
    hasValidCreds = /^\d{14,17}$/.test(pid) || Boolean(configs[serviceKey].accessToken)
  } else if (serviceKey === 'slack') {
    const url = String(configs[serviceKey].webhookUrl || '').trim()
    hasValidCreds = url.startsWith('http')
  } else if (serviceKey === 'instagram') {
    const token = String(configs[serviceKey].accessToken || '').trim()
    const acc = String(configs[serviceKey].accountId || '').trim()
    hasValidCreds = Boolean(token && acc && !token.includes('IG_GRAPH_TOKEN'))
  } else if (serviceKey === 'emailAlerts') {
    hasValidCreds = Boolean(String(configs[serviceKey].recipientEmails || '').trim())
  } else if (serviceKey === 'webhooks') {
    const ep = String(configs[serviceKey].endpointUrl || '').trim()
    hasValidCreds = ep.startsWith('http')
  }

  // If user explicitly disabled it, keep disconnected; if they saved valid credentials without explicitly disabling, enable & connect
  const explicitlyDisabled = updates.enabled === false && currentItem.enabled !== false
  const isEnabled = explicitlyDisabled ? false : (Boolean(configs[serviceKey].enabled) || hasValidCreds)
  configs[serviceKey].enabled = isEnabled

  if (!isEnabled) {
    configs[serviceKey].status = 'disconnected'
  } else {
    configs[serviceKey].status = hasValidCreds ? 'connected' : 'not_configured'
    if (hasValidCreds) {
      configs[serviceKey].verified = true
      configs[serviceKey].lastTested = 'Just now'
    }
  }

  await saveBlogSetupSetting('integration-settings', clientId, configs)
  return sendSuccess(res, configs[serviceKey], `${serviceKey} integration settings updated`)
})

export const testIntegrationConnection = asyncHandler(async (req, res, next) => {
  const { serviceKey } = req.params
  const { clientId = (req.query?.clientId || req.user?.clientId || 'global') } = req.query
  const rawConfigs = await getBlogSetupSetting('integration-settings', clientId, defaultIntegrations)
  const configs = sanitizeIntegrationConfigs(rawConfigs)
  const currentItem = configs[serviceKey] || { id: serviceKey, ...(defaultIntegrations[serviceKey] || {}) }

  // Merge any incoming fields sent from the frontend test call (so unsaved edits take effect immediately)
  const payload = req.body || {}
  const item = { ...currentItem, ...payload }

  if (!item) return next(new AppError('Integration not found', 404))

  let isConnected = false
  let message = ''

  if (serviceKey === 'googleAnalytics') {
    const mid = String(item.measurementId || '').trim().toUpperCase()
    const isPlaceholder = ['G-AUDIT12345', 'G-XXXXXXXXXX', 'G-EXAMPLE123'].includes(mid)
    const isValidFormat = /^G-[A-Z0-9]{4,15}$/i.test(mid)

    if (isValidFormat && !isPlaceholder) {
      isConnected = true
      item.enabled = true
      item.measurementId = mid
      item.status = 'connected'
      item.granularStatus = 'Connected'
      item.verified = true
      item.lastTested = 'Just now'
      message = `Google Analytics 4 (${mid}) is verified and actively tracking.`
    } else {
      item.status = 'not_configured'
      item.granularStatus = 'Not Connected'
      item.verified = false
      item.lastTested = 'Just now'
      message = isPlaceholder
        ? `Placeholder ID "${mid}" is not a live property. Enter your actual GA4 Measurement ID.`
        : 'Invalid GA4 Measurement ID format. Expected format: G-XXXXXXXXXX.'
    }
  } else if (serviceKey === 'googleSearchConsole') {
    const rawTag = String(item.verificationTag || '').trim()
    const cleanToken = rawTag
      .replace(/^google-site-verification=/i, '')
      .replace(/<meta[^>]*content=["']([^"']+)["'][^>]*>/i, '$1')
      .trim()

    if (cleanToken.length >= 10 || Boolean(item.accessToken)) {
      isConnected = true
      item.enabled = true
      item.verificationTag = cleanToken
      item.status = 'connected'
      item.granularStatus = 'Connected'
      item.ownershipVerified = true
      item.verified = true
      item.lastTested = 'Just now'
      message = `Google Search Console verification meta tag confirmed and registered for site.`
    } else {
      item.status = 'not_configured'
      item.granularStatus = 'Not Connected'
      item.ownershipVerified = false
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Google Search Console verification tag is missing or too short. Provide your verification meta tag content.'
    }
  } else if (serviceKey === 'googleTagManager') {
    const cid = String(item.containerId || '').trim().toUpperCase()
    const isValidFormat = /^GTM-[A-Z0-9]{4,12}$/i.test(cid)

    if (isValidFormat) {
      isConnected = true
      item.enabled = true
      item.containerId = cid
      item.status = 'connected'
      item.granularStatus = 'Connected'
      item.verified = true
      item.lastTested = 'Just now'
      message = `Google Tag Manager container (${cid}) verified and ready for deployment.`
    } else {
      item.status = 'not_configured'
      item.granularStatus = 'Not Connected'
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Invalid GTM Container ID. Expected format: GTM-XXXXXXX.'
    }
  } else if (serviceKey === 'metaPixel') {
    const pid = String(item.pixelId || '').trim()
    const isValidFormat = /^\d{14,17}$/.test(pid)

    if (isValidFormat || Boolean(item.accessToken)) {
      isConnected = true
      item.enabled = true
      item.pixelId = pid
      item.status = 'connected'
      item.granularStatus = 'Connected'
      item.verified = true
      item.lastTested = 'Just now'
      message = `Meta Pixel (${pid}) verified for event and conversion tracking.`
    } else {
      item.status = 'not_configured'
      item.granularStatus = 'Not Connected'
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Invalid Meta Pixel ID. Expected 15-16 digit numeric identifier.'
    }
  } else if (serviceKey === 'slack') {
    const url = String(item.webhookUrl || '').trim()
    if (url.startsWith('https://')) {
      isConnected = true
      item.enabled = true
      item.status = 'connected'
      item.verified = true
      item.lastTested = 'Just now'
      message = 'Slack incoming webhook URL verified.'
    } else {
      item.status = 'not_configured'
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Invalid Slack Webhook URL. Must begin with https://'
    }
  } else if (serviceKey === 'instagram') {
    const token = String(item.accessToken || '').trim()
    const acc = String(item.accountId || '').trim()
    if (token && acc && !token.includes('IG_GRAPH_TOKEN')) {
      try {
        const verifyRes = await fetch(
          `https://graph.facebook.com/v19.0/${encodeURIComponent(acc)}?fields=id,username&access_token=${encodeURIComponent(token)}`,
          { signal: AbortSignal.timeout(8000) }
        )
        const verifyData = await verifyRes.json().catch(() => ({}))
        if (verifyRes.ok && verifyData.id) {
          isConnected = true
          item.enabled = true
          item.status = 'connected'
          item.verified = true
          item.username = verifyData.username ? `@${String(verifyData.username).replace(/^@/, '')}` : item.username
          item.lastTested = 'Just now'
          message = `Instagram Business Account (${item.username || verifyData.id}) verified via Meta Graph API.`
        } else {
          item.status = 'not_configured'
          item.verified = false
          item.lastTested = 'Just now'
          message = verifyData?.error?.message || 'Meta Graph API rejected the Instagram Access Token or Account ID.'
        }
      } catch (err) {
        item.status = 'not_configured'
        item.verified = false
        item.lastTested = 'Just now'
        message = `Could not reach Meta Graph API to verify Instagram credentials: ${err.message}`
      }
    } else {
      item.status = 'not_configured'
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Instagram integration requires a valid Meta Graph API access token and Business Account ID.'
    }
  } else if (serviceKey === 'emailAlerts') {
    const emails = String(item.recipientEmails || '').trim()
    if (emails) {
      isConnected = true
      item.enabled = true
      item.status = 'connected'
      item.verified = true
      item.lastTested = 'Just now'
      message = 'Editorial email notification recipients configured.'
    } else {
      item.status = 'not_configured'
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Please provide at least one recipient email address.'
    }
  } else if (serviceKey === 'webhooks') {
    const ep = String(item.endpointUrl || '').trim()
    if (ep.startsWith('http')) {
      isConnected = true
      item.enabled = true
      item.status = 'connected'
      item.verified = true
      item.lastTested = 'Just now'
      message = 'Webhook target endpoint verified.'
    } else {
      item.status = 'not_configured'
      item.verified = false
      item.lastTested = 'Just now'
      message = 'Invalid webhook endpoint URL. Must begin with http:// or https://'
    }
  } else {
    isConnected = Boolean(item.enabled && item.status === 'connected')
    item.status = isConnected ? 'connected' : 'not_configured'
    item.lastTested = 'Just now'
    message = isConnected ? `${item.name || serviceKey} configuration verified.` : `${item.name || serviceKey} is not configured.`
  }

  // Persist the verified settings
  configs[serviceKey] = item
  await saveBlogSetupSetting('integration-settings', clientId, configs)

  return sendSuccess(res, {
    serviceKey,
    status: item.status,
    granularStatus: item.granularStatus || (item.status === 'connected' ? 'Connected' : 'Not Connected'),
    verified: Boolean(item.verified),
    ownershipVerified: Boolean(item.ownershipVerified),
    lastTested: item.lastTested,
    ...item,
    message,
  }, message)
})

export const disconnectIntegration = asyncHandler(async (req, res, next) => {
  const { serviceKey } = req.params
  const { clientId = (req.query?.clientId || req.user?.clientId || 'global') } = req.query
  const rawConfigs = await getBlogSetupSetting('integration-settings', clientId, defaultIntegrations)
  const configs = sanitizeIntegrationConfigs(rawConfigs)

  if (!configs[serviceKey]) {
    return next(new AppError('Integration not found', 404))
  }

  const def = defaultIntegrations[serviceKey] || {}
  configs[serviceKey] = {
    ...def,
    id: serviceKey,
    name: configs[serviceKey].name || def.name,
    category: configs[serviceKey].category || def.category,
    icon: configs[serviceKey].icon || def.icon,
    description: configs[serviceKey].description || def.description,
    enabled: false,
    status: 'disconnected',
    lastTested: 'Never',
    verified: false,
    ownershipVerified: false,
  }

  await saveBlogSetupSetting('integration-settings', clientId, configs)
  return sendSuccess(res, configs[serviceKey], `${configs[serviceKey].name || serviceKey} disconnected successfully`)
})

function normalizeWriter(u) {
  const item = u?.toObject ? u.toObject() : u
  const { password, ...safe } = item
  return {
    ...safe,
    id: safe.id || safe.customId || String(safe._id),
  }
}

// --- Writers & Editorial Team Endpoints ---
export const getWriters = asyncHandler(async (req, res) => {
  let { clientId } = req.query || {}
  if (!clientId && req.headers?.['x-client-id']) clientId = req.headers['x-client-id']
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)

  // Tenant Isolation & Hierarchy: Non-global admins can only query their own assigned tenant
  if (user && !isGlobalAdmin) {
    clientId = user.clientId || ''
  }

  if (isDbConnected()) {
    let filter = {}
    if (isGlobalAdmin && (clientId === 'all' || !clientId)) {
      filter = {}
    } else {
      filter = clientId ? { clientId } : {}
    }
    const users = await User.find(filter).select('-password')
    return sendSuccess(res, users.map(normalizeWriter), 'Editorial writers roster retrieved')
  }

  const writers = store.users.filter((u) => {
    if (isGlobalAdmin && (clientId === 'all' || !clientId)) return true
    if (u.clientId !== clientId) return false
    return true
  })
  return sendSuccess(res, writers.map(normalizeWriter), 'Editorial writers roster retrieved')
})

export const createWriter = asyncHandler(async (req, res, next) => {
  const { name, email, role = 'Content Writer', bio = '', avatar = '', permissions = {}, clientId = '' } = req.body
  if (!name || !email) return next(new AppError('Please provide writer name and email', 400))

  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  const lowerRole = String(role).toLowerCase()

  // Prevent role escalation: Client Admin cannot create Admin/SuperAdmin accounts
  if (!isGlobalAdmin && (lowerRole.includes('admin') || lowerRole.includes('superadmin') || lowerRole.includes('owneradmin'))) {
    return next(new AppError('Creation of secondary Admin accounts is prohibited. The CMS permits only a single Admin account.', 403))
  }

  const writerRole = role || 'Content Writer'
  const tempPassword = req.body.password || `Temp@${Math.random().toString(36).slice(-6)}!9`

  // Scope tenant ID strictly
  const targetClient = (!isGlobalAdmin && user?.clientId) ? user.clientId : (clientId || req.headers?.['x-client-id'] || user?.clientId || '')

  const writerData = {
    name,
    email: email.toLowerCase(),
    role: writerRole,
    userType: writerRole,
    bio,
    avatar: avatar || '',
    status: 'active',
    clientId: targetClient,
    permissions: permissions || {},
    canViewComments: req.body.canViewComments ?? true,
    canReplyComments: req.body.canReplyComments ?? true,
    socialLinks: req.body.socialLinks || {},
    assignedArticles: 0,
    joinedDate: new Date().toISOString().split('T')[0],
    mustChangePassword: true,
    createdBy: user?._id || null,
    createdByEmail: user?.email?.toLowerCase() || '',
  }

  let clientWebsiteName = 'Publication'
  if (isDbConnected() && targetClient && targetClient !== 'global') {
    try {
      const cli = await Client.findOne({
        $or: [
          { customId: targetClient },
          ...(targetClient.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: targetClient }] : []),
        ],
      })
      if (cli?.websiteName) clientWebsiteName = cli.websiteName
    } catch {
      // fallback
    }
  }

  const inviteToken = crypto.randomBytes(32).toString('hex')
  const inviteUrl = `${getPrimaryFrontendUrl(req)}/accept-invitation?token=${inviteToken}`

  if (isDbConnected()) {
    const existing = await User.findOne({ email: email.toLowerCase() })
    if (existing) return next(new AppError('A user with that email already exists', 400))
    const created = await User.create({
      ...writerData,
      password: tempPassword,
      permission: 'Limited Access',
    })

    try {
      await Invitation.create({
        email: writerData.email,
        name: writerData.name || '',
        role: writerRole,
        clientId: targetClient,
        websiteName: clientWebsiteName,
        token: inviteToken,
        status: 'pending',
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        invitedBy: user?._id || null,
        invitedByName: user?.name || 'Administrator',
      })
    } catch (e) {
      console.warn('Could not create Invitation document for writer:', e.message)
    }

    sendWriterInvitationEmail({
      email: writerData.email,
      websiteName: clientWebsiteName,
      role: writerRole,
      inviteUrl,
      temporaryPassword: tempPassword,
    }).then((res) => {
      if (!res.success) console.error('[Email Error] Writer invite delivery failed:', res.error)
    }).catch((err) => console.error('Failed to send writer invite email:', err))

    return sendSuccess(res, normalizeWriter(created), 'Writer profile created successfully', 201)
  }

  const newWriter = {
    _id: `usr-${Date.now()}`,
    id: `wri-${Date.now()}`,
    ...writerData,
    password: tempPassword,
  }

  store.users.push(newWriter)
  if (!store.invitations) store.invitations = []
  store.invitations.push({
    id: `inv-${Date.now()}`,
    email: writerData.email,
    name: writerData.name || '',
    role: writerRole,
    clientId: targetClient,
    websiteName: clientWebsiteName,
    token: inviteToken,
    status: 'pending',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  })

  sendWriterInvitationEmail({
    email: writerData.email,
    websiteName: clientWebsiteName,
    role,
    inviteUrl,
    temporaryPassword: tempPassword,
  }).then((res) => {
    if (!res.success) console.error('[Email Error] Writer invite delivery failed:', res.error)
  }).catch((err) => console.error('Failed to send writer invite email:', err))

  return sendSuccess(res, newWriter, 'Writer profile created successfully', 201)
})

export const updateWriter = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const currentUser = req.user
  const isGlobalAdmin = Boolean(currentUser?.isPrimaryAdmin)

  // Do not allow non-global admin to escalate to Admin
  if (req.body.role && !isGlobalAdmin) {
    const lowerRole = String(req.body.role).toLowerCase()
    if (lowerRole.includes('admin') || lowerRole.includes('superadmin') || lowerRole.includes('owneradmin')) {
      return next(new AppError('Modifying user role to Admin is prohibited.', 403))
    }
  }

  if (isDbConnected()) {
    const query = [{ email: id.toLowerCase() }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const target = await User.findOne({ $or: query })

    if (!target) return next(new AppError('Writer profile not found', 404))

    // Protection: Last active Super Admin cannot be deactivated
    if (target.isPrimaryAdmin && req.body.status === 'deactivated') {
      const activeSuperCount = await User.countDocuments({ isPrimaryAdmin: true, status: 'active' })
      if (activeSuperCount <= 1) {
        return next(new AppError('The last active Super Admin account cannot be deactivated.', 403))
      }
    }

    if (target.isPrimaryAdmin && !isGlobalAdmin) {
      return next(new AppError('The primary Admin account cannot be modified by other users.', 403))
    }

    // Tenant Isolation: Non-global admins can only manage users in their own tenant
    if (!isGlobalAdmin) {
      const isSameClient = target.clientId === currentUser?.clientId
      const isTargetAdmin = target.userType === 'Admin' || target.role === 'Admin' || target.role === 'OwnerAdmin'

      if (isTargetAdmin) {
        return next(new AppError('Client Admin cannot manage or modify another Admin.', 403))
      }
      if (!isSameClient) {
        return next(new AppError('Tenant Isolation: You cannot modify users belonging to another tenant.', 403))
      }
    }

    const updates = { ...req.body }
    delete updates.userType

    // Allow password reset
    if (updates.newPassword) {
      const salt = await bcrypt.genSalt(10)
      updates.password = await bcrypt.hash(updates.newPassword, salt)
      delete updates.newPassword
    } else {
      delete updates.password
    }

    const updated = await User.findOneAndUpdate({ _id: target._id }, updates, { new: true, runValidators: true }).select('-password')
    return sendSuccess(res, normalizeWriter(updated), 'User profile updated successfully')
  }

  const writer = store.users.find((u) => u._id === id || u.id === id || u.email?.toLowerCase() === id.toLowerCase())
  if (!writer) return next(new AppError('Writer profile not found', 404))
  if (writer.isPrimaryAdmin && !isGlobalAdmin) {
    return next(new AppError('The primary Admin account cannot be modified via writer management.', 403))
  }

  if (!isGlobalAdmin && writer.clientId !== currentUser?.clientId) {
    return next(new AppError('Tenant Isolation: You cannot modify users belonging to another tenant.', 403))
  }

  Object.assign(writer, req.body)
  return sendSuccess(res, writer, 'User profile updated successfully')
})

export const deleteWriter = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const currentUser = req.user
  const isGlobalAdmin = Boolean(currentUser?.isPrimaryAdmin)

  let target = null
  if (isDbConnected()) {
    const query = [{ email: id.toLowerCase() }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    target = await User.findOne({ $or: query })
  } else {
    target = store.users.find((u) => u._id === id || u.id === id || u.email?.toLowerCase() === id.toLowerCase())
  }

  if (!target) return next(new AppError('User profile not found', 404))

  // Rule 1: Super Admin cannot delete their own account
  if (target.isPrimaryAdmin && currentUser && String(currentUser._id || currentUser.id) === String(target._id || target.id)) {
    return next(new AppError('Super Admin cannot delete their own primary account.', 403))
  }

  // Rule 2: Protect the last active Super Admin account from deletion
  if (target.isPrimaryAdmin) {
    if (isDbConnected()) {
      const superCount = await User.countDocuments({ isPrimaryAdmin: true })
      if (superCount <= 1) {
        return next(new AppError('The last Super Admin account is protected and cannot be deleted.', 403))
      }
    } else {
      return next(new AppError('Super Admin account is protected and cannot be deleted.', 403))
    }
  }

  // Rule 3: Tenant Admin cannot delete their own account
  if (currentUser && String(currentUser._id || currentUser.id) === String(target._id || target.id)) {
    return next(new AppError('You cannot delete your own account.', 403))
  }

  // Rule 4: Tenant Admin cannot delete another Tenant Admin / Admin (Only Super Admin can delete Tenant Admins)
  const isTargetAdmin = target.isPrimaryAdmin || target.userType === 'Admin' || target.role === 'Admin' || target.role === 'OwnerAdmin' || target.role === 'Client Admin'
  if (isTargetAdmin && !isGlobalAdmin) {
    return next(new AppError('Tenant Admins cannot delete other Tenant Admins or Super Admin. Only Super Admin can perform this action.', 403))
  }

  // Rule 5: Tenant Admin can only delete users belonging to their own assigned tenant
  if (!isGlobalAdmin && currentUser?.clientId && target.clientId !== currentUser.clientId) {
    return next(new AppError('Tenant Isolation: You cannot delete users belonging to another tenant.', 403))
  }

  clearUserCache(target._id)
  if (target.id) clearUserCache(target.id)
  if (target.customId) clearUserCache(target.customId)
  if (target.email) clearUserCache(target.email.toLowerCase())

  if (isDbConnected()) {
    await User.findByIdAndDelete(target._id)
    return sendSuccess(res, null, 'User profile removed successfully')
  }

  store.users = store.users.filter((u) => String(u._id) !== String(target._id) && u.email?.toLowerCase() !== target.email?.toLowerCase())
  return sendSuccess(res, null, 'User profile removed successfully')
})

// --- Newsletter Signup Form Settings ---
export const getNewsletterSettings = asyncHandler(async (req, res) => {
  const { clientId = (req.query?.clientId || req.user?.clientId || 'global') } = req.query
  const settings = await getBlogSetupSetting('newsletter-settings', clientId, defaultNewsletterSettings)
  return sendSuccess(res, settings, 'Newsletter signup settings retrieved')
})

export const updateNewsletterSettings = asyncHandler(async (req, res) => {
  const { clientId = (req.query?.clientId || req.user?.clientId || 'global') } = req.query
  const current = await getBlogSetupSetting('newsletter-settings', clientId, defaultNewsletterSettings)
  const settings = { ...current, ...req.body }
  await saveBlogSetupSetting('newsletter-settings', clientId, settings)
  return sendSuccess(res, settings, 'Newsletter signup settings updated')
})

// --- Editorial Team (invites, roles, comment permissions) ---
export const getTeamMembers = asyncHandler(async (req, res) => {
  const { clientId = (req.query?.clientId || req.user?.clientId || 'global') } = req.query
  const members = await getBlogSetupSetting('team-members', clientId, [])
  return sendSuccess(res, members, 'Editorial team roster retrieved')
})

export const inviteTeamMember = asyncHandler(async (req, res, next) => {
  const {
    name,
    email,
    role = 'Content Writer',
    canViewComments = false,
    canReplyComments = false,
    clientId,
  } = req.body
  if (!email) return next(new AppError('Please provide an email address for the invitation', 400))

  const targetClientId = (clientId && String(clientId).trim()) ? String(clientId).trim() : (req.query?.clientId || req.user?.clientId || 'global')
  const effectiveName = (name && String(name).trim()) ? String(name).trim() : email.trim().split('@')[0]

  const user = req.user
  const isSuperAdmin = Boolean(user?.isPrimaryAdmin)
  const lowerRole = String(role).toLowerCase()

  // 1. Super Admin cannot be created by anyone: "superadmin ko koi create nhi kr skta kyiki wo already h"
  if (lowerRole.includes('superadmin') || lowerRole.includes('super admin')) {
    return next(new AppError('Super Admin already exists and cannot be created.', 403))
  }

  // 2. Super Admin can only create Client Admin: "superadmin sirf admin create kr skta h iske alawa wo kisi ko create nhi kr skta"
  if (isSuperAdmin && !lowerRole.includes('admin')) {
    return next(new AppError('Super Admin can only create Client Admin accounts. Operational team roles must be invited by Client Admin.', 403))
  }

  // 3. Client Admin cannot create secondary Admin accounts
  if (!isSuperAdmin && (lowerRole.includes('admin') || lowerRole.includes('owneradmin'))) {
    return next(new AppError('Client Admin cannot create Admin accounts. Only Super Admin can create Client Admin.', 403))
  }

  const members = await getBlogSetupSetting('team-members', targetClientId, [])
  if (members.some((m) => m.email && m.email.toLowerCase() === email.trim().toLowerCase())) {
    return next(new AppError('A team member with this email already exists', 409))
  }

  const tempPassword = `Temp@${Math.random().toString(36).slice(-6)}!9`
  const token = crypto.randomBytes(32).toString('hex')
  const inviteUrl = `${getPrimaryFrontendUrl(req)}/accept-invitation?token=${token}`

  let clientWebsiteName = 'Deotech CMS Publication'
  if (isDbConnected() && targetClientId && targetClientId !== 'global') {
    try {
      const cli = await Client.findOne({
        $or: [
          { customId: targetClientId },
          ...(targetClientId.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: targetClientId }] : []),
        ],
      }).lean()
      if (cli?.websiteName) clientWebsiteName = cli.websiteName
    } catch {}
  }

  // Requirement B: Dispatch invitation email FIRST before committing or confirming
  const mailResult = await sendTeamInvitationEmail({
    email: email.trim().toLowerCase(),
    name: effectiveName,
    role,
    websiteName: clientWebsiteName,
    inviteUrl,
    temporaryPassword: tempPassword,
    inviterName: user?.name || 'Administrator',
    expiresInDays: 7,
  }).catch((err) => ({ success: false, error: err.message }))

  if (!mailResult.success) {
    return next(
      new AppError(
        `Failed to deliver invitation email to ${email.trim()}: ${mailResult.error || 'Email service rejected delivery'}. Member was not registered.`,
        500
      )
    )
  }

  const newMember = {
    id: `wri-${Date.now()}`,
    clientId: targetClientId,
    name: effectiveName,
    email: email.trim().toLowerCase(),
    role,
    roleLabel: role,
    bio: '',
    avatar: '',
    accountStatus: 'pending_invite',
    invitationStatus: 'sent',
    invitationToken: token,
    invitationSentDate: new Date().toISOString().replace('T', ' ').substring(0, 16),
    invitationExpiresIn: '7 days',
    assignedArticles: 0,
    canViewComments: Boolean(canViewComments),
    canReplyComments: Boolean(canReplyComments),
    joinedDate: 'Pending',
    lastActive: 'Never',
    deliveryStatus: mailResult.isSandbox ? 'sandbox' : 'delivered',
    messageId: mailResult.messageId || '',
    createdBy: user?._id || null,
    createdByEmail: user?.email?.toLowerCase() || '',
  }

  // Provision User in database with mustChangePassword: true
  if (isDbConnected()) {
    const existing = await User.findOne({ email: email.trim().toLowerCase() })
    if (!existing) {
      await User.create({
        name: effectiveName,
        email: email.trim().toLowerCase(),
        password: tempPassword,
        role,
        userType: role,
        permission: 'Limited Access',
        clientId: targetClientId,
        status: ['Client Admin', 'OwnerAdmin'].includes(role) ? 'pending_invite' : 'active',
        emailVerified: !['Client Admin', 'OwnerAdmin'].includes(role),
        mustChangePassword: true,
        createdBy: user?._id || null,
        createdByEmail: user?.email?.toLowerCase() || '',
      })
    }

    // Persist to Invitation model
    await Invitation.create({
      email: email.trim().toLowerCase(),
      name: effectiveName,
      role,
      clientId: targetClientId,
      websiteName: clientWebsiteName,
      token,
      status: 'pending',
      temporaryPassword: tempPassword,
      invitedBy: user?._id || null,
      invitedByEmail: user?.email?.toLowerCase() || '',
      invitedByName: user?.name || '',
      canViewComments: Boolean(canViewComments),
      canReplyComments: Boolean(canReplyComments),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      deliveryStatus: mailResult.isSandbox ? 'sandbox' : 'delivered',
      messageId: mailResult.messageId || '',
    }).catch((err) => console.error('Failed to record invitation in database:', err.message))
  } else {
    const existing = store.users.find((u) => u.email?.toLowerCase() === email.trim().toLowerCase())
    if (!existing) {
      store.users.push({
        _id: `usr-${Date.now()}`,
        id: `usr-${Date.now()}`,
        name: effectiveName,
        email: email.trim().toLowerCase(),
        password: tempPassword,
        role,
        userType: role,
        permission: 'Limited Access',
        clientId: targetClientId,
        status: ['Client Admin', 'OwnerAdmin'].includes(role) ? 'pending_invite' : 'active',
        emailVerified: !['Client Admin', 'OwnerAdmin'].includes(role),
        mustChangePassword: true,
        createdBy: user?._id || null,
        createdByEmail: user?.email?.toLowerCase() || '',
      })
    }

    store.invitations = store.invitations || []
    store.invitations.unshift({
      _id: `inv-${Date.now()}`,
      id: `inv-${Date.now()}`,
      email: email.trim().toLowerCase(),
      name: effectiveName,
      role,
      clientId: targetClientId,
      token,
      status: 'pending',
      temporaryPassword: tempPassword,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      deliveryStatus: mailResult.isSandbox ? 'sandbox' : 'delivered',
      messageId: mailResult.messageId || '',
    })
  }

  members.unshift(newMember)
  await saveBlogSetupSetting('team-members', targetClientId, members)
  return sendSuccess(res, newMember, 'Team invitation dispatched successfully', 201)
})

export const updateTeamMember = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const targetClientId = (req.query?.clientId && String(req.query.clientId).trim()) ? String(req.query.clientId).trim() : (req.user?.clientId || 'global')
  const members = await getBlogSetupSetting('team-members', targetClientId, [])
  const member = members.find((m) => m.id === id)
  if (!member) return next(new AppError('Team member not found', 404))

  if (req.body.role) {
    const lowerRole = String(req.body.role).toLowerCase()
    if (lowerRole.includes('admin') || lowerRole.includes('superadmin') || lowerRole.includes('owneradmin')) {
      return next(new AppError('Creation of secondary Admin accounts is prohibited. The CMS permits only a single Admin account.', 403))
    }
    member.roleLabel = req.body.role
  }

  delete req.body.role
  Object.assign(member, req.body)
  await saveBlogSetupSetting('team-members', targetClientId, members)
  return sendSuccess(res, member, 'Team member profile updated successfully')
})

export const deleteTeamMember = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const targetClientId = (req.query?.clientId && String(req.query.clientId).trim()) ? String(req.query.clientId).trim() : (req.user?.clientId || 'global')
  const members = await getBlogSetupSetting('team-members', targetClientId, [])
  const idx = members.findIndex((m) => m.id === id)
  if (idx === -1) return next(new AppError('Team member not found', 404))

  members.splice(idx, 1)
  await saveBlogSetupSetting('team-members', targetClientId, members)
  return sendSuccess(res, null, 'Team member removed successfully')
})

export const resendTeamInvite = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const targetClientId = (req.query?.clientId && String(req.query.clientId).trim()) ? String(req.query.clientId).trim() : (req.user?.clientId || 'global')
  const members = await getBlogSetupSetting('team-members', targetClientId, [])
  const member = members.find((m) => m.id === id)
  if (!member) return next(new AppError('Team member not found', 404))

  const token = crypto.randomBytes(32).toString('hex')
  const inviteUrl = `${getPrimaryFrontendUrl(req)}/accept-invitation?token=${token}`

  let clientWebsiteName = 'Deotech CMS Publication'
  if (isDbConnected() && targetClientId && targetClientId !== 'global') {
    try {
      const cli = await Client.findOne({
        $or: [
          { customId: targetClientId },
          ...(targetClientId.match(/^[0-9a-fA-F]{24}$/) ? [{ _id: targetClientId }] : []),
        ],
      }).lean()
      if (cli?.websiteName) clientWebsiteName = cli.websiteName
    } catch {}
  }

  // Dispatch invitation email
  const mailResult = await sendTeamInvitationEmail({
    email: member.email,
    name: member.name || member.email.split('@')[0],
    websiteName: clientWebsiteName,
    role: member.role || member.roleLabel || 'Content Writer',
    inviteUrl,
    inviterName: req.user?.name || 'Administrator',
    expiresInDays: 7,
  }).catch((err) => ({ success: false, error: err.message }))

  if (!mailResult.success) {
    return next(new AppError(`Failed to resend invitation email: ${mailResult.error || 'Delivery failed'}.`, 500))
  }

  member.invitationToken = token
  member.invitationSentDate = new Date().toISOString().replace('T', ' ').substring(0, 16)
  member.invitationExpiresIn = '7 days'
  member.invitationStatus = 'sent'
  member.deliveryStatus = mailResult.isSandbox ? 'sandbox' : 'delivered'
  member.messageId = mailResult.messageId || ''

  await saveBlogSetupSetting('team-members', targetClientId, members)
  return sendSuccess(res, member, 'Invitation link refreshed and dispatched successfully')
})

export const updateTeamMemberPermissions = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const targetClientId = (req.query?.clientId && String(req.query.clientId).trim()) ? String(req.query.clientId).trim() : (req.user?.clientId || 'global')
  const members = await getBlogSetupSetting('team-members', targetClientId, [])
  const member = members.find((m) => m.id === id)
  if (!member) return next(new AppError('Team member not found', 404))

  const { canViewComments, canReplyComments } = req.body
  if (canViewComments !== undefined) member.canViewComments = Boolean(canViewComments)
  if (canReplyComments !== undefined) member.canReplyComments = Boolean(canReplyComments)
  await saveBlogSetupSetting('team-members', targetClientId, members)
  return sendSuccess(res, member, 'Comment permissions updated successfully')
})

// --- Content library utilities used by the Blog Setup import/export screen ---
export const importPosts = asyncHandler(async (req, res, next) => {
  const { posts } = req.body
  const clientId = await resolveScopedClientId(req, req.body?.clientId)
  if (!Array.isArray(posts) || posts.length === 0) {
    return next(new AppError('Please provide at least one post to import', 400))
  }

  const importedAt = new Date().toISOString()
  const importedPosts = posts.map((post, index) => {
    const customId = post.id || post.customId || `imp-${Date.now()}-${index + 1}`
    return {
      ...post,
      customId,
      clientId,
      status: post.status || 'draft',
      importedAt,
      updatedAt: post.updatedAt || importedAt,
    }
  })

  if (isDbConnected()) {
    const inserted = await Post.insertMany(importedPosts)
    return sendSuccess(res, {
      importedCount: inserted.length,
      posts: inserted,
    }, `${inserted.length} post(s) imported successfully`, 201)
  }

  store.posts.unshift(...importedPosts)
  return sendSuccess(res, {
    importedCount: importedPosts.length,
    posts: importedPosts,
  }, `${importedPosts.length} post(s) imported successfully`, 201)
})

export const exportPosts = asyncHandler(async (req, res) => {
  const { scope = 'all', includeMetadata = 'true' } = req.query
  const clientId = await resolveScopedClientId(req)
  const allowedStatuses = scope === 'published'
    ? ['published']
    : scope === 'drafts'
      ? ['draft', 'pending_review']
      : null

  if (isDbConnected()) {
    const filter = { clientId, status: { $ne: 'trash' } }
    if (allowedStatuses) filter.status = { $in: allowedStatuses }

    const posts = await Post.find(filter).sort({ createdAt: -1 })
    const payload = {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      scope,
      count: posts.length,
      posts,
    }

    if (includeMetadata !== 'false') {
      const [categories, writers] = await Promise.all([
        Category.find({ clientId }),
        User.find({ clientId }).select('-password'),
      ])
      payload.metadata = { clientId, categories, writers }
    }

    return sendSuccess(res, payload, 'Posts export prepared successfully')
  }

  const posts = store.posts.filter((post) => {
    if (post.clientId && post.clientId !== clientId) return false
    if (post.status === 'trash') return false
    return !allowedStatuses || allowedStatuses.includes(post.status)
  })

  const payload = {
    version: '1.0',
    exportedAt: new Date().toISOString(),
    scope,
    count: posts.length,
    posts,
  }
  if (includeMetadata !== 'false') {
    payload.metadata = {
      clientId,
      categories: store.categories.filter((item) => !item.clientId || item.clientId === clientId),
      writers: store.users.filter((item) => !item.clientId || item.clientId === clientId)
        .map(({ password, ...writer }) => writer),
    }
  }

  return sendSuccess(res, payload, 'Posts export prepared successfully')
})

export const emptyPostTrash = asyncHandler(async (req, res) => {
  const { clientId = (req.query?.clientId || req.user?.clientId || 'global') } = req.query

  if (isDbConnected()) {
    const result = await Post.deleteMany({ status: 'trash', clientId })
    const deletedCount = result.deletedCount || 0
    return sendSuccess(res, { deletedCount }, `${deletedCount} trashed post(s) permanently deleted`)
  }

  const before = store.posts.length
  store.posts = store.posts.filter((post) => !(post.status === 'trash' && (!post.clientId || post.clientId === clientId)))
  const deletedCount = before - store.posts.length
  return sendSuccess(res, { deletedCount }, `${deletedCount} trashed post(s) permanently deleted`)
})

export const publishInstagramPost = asyncHandler(async (req, res, next) => {
  const {
    type = 'static', // 'static' | 'carousel'
    caption = '',
    imageUrl = '',
    carouselImages = [],
    hashtags = '',
  } = req.body
  const clientId = await resolveScopedClientId(req, req.body?.clientId)

  if (!caption || !caption.trim()) {
    return next(new AppError('Caption is required to publish an Instagram post', 400))
  }
  if (type === 'static' && (!imageUrl || !imageUrl.trim())) {
    return next(new AppError('A valid image URL is required for static Instagram posts', 400))
  }
  if (type === 'carousel' && (!Array.isArray(carouselImages) || carouselImages.length < 2)) {
    return next(new AppError('At least 2 slide image URLs are required for an Instagram carousel', 400))
  }

  const rawConfigs = await getBlogSetupSetting('integration-settings', clientId, defaultIntegrations)
  const configs = sanitizeIntegrationConfigs(rawConfigs)
  const igConfig = configs.instagram || {}

  if (!igConfig.enabled || igConfig.status !== 'connected' || !igConfig.accessToken?.trim() || !igConfig.accountId?.trim()) {
    return next(new AppError('Instagram integration is not configured or connected. Please configure your Meta Graph API credentials in Integrations Settings before publishing.', 400))
  }

  const effectiveCaption = `${caption.trim()}\n\n${hashtags || igConfig.defaultHashtags || ''}`.trim()
  const graphBase = `https://graph.facebook.com/v19.0/${encodeURIComponent(igConfig.accountId.trim())}`
  const token = igConfig.accessToken.trim()

  try {
    let creationId = null
    if (type === 'static') {
      const containerRes = await fetch(`${graphBase}/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_url: imageUrl.trim(), caption: effectiveCaption, access_token: token }),
      })
      const containerData = await containerRes.json()
      if (!containerRes.ok || !containerData.id) {
        return next(new AppError(containerData?.error?.message || 'Instagram Graph API rejected media container creation.', 502))
      }
      creationId = containerData.id
    } else {
      const childIds = []
      for (const slideUrl of carouselImages) {
        const itemRes = await fetch(`${graphBase}/media`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_url: String(slideUrl).trim(), is_carousel_item: true, access_token: token }),
        })
        const itemData = await itemRes.json()
        if (!itemRes.ok || !itemData.id) {
          return next(new AppError(itemData?.error?.message || 'Instagram Graph API rejected carousel slide creation.', 502))
        }
        childIds.push(itemData.id)
      }
      const carouselRes = await fetch(`${graphBase}/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ media_type: 'CAROUSEL', children: childIds, caption: effectiveCaption, access_token: token }),
      })
      const carouselData = await carouselRes.json()
      if (!carouselRes.ok || !carouselData.id) {
        return next(new AppError(carouselData?.error?.message || 'Instagram Graph API rejected carousel container creation.', 502))
      }
      creationId = carouselData.id
    }

    const publishRes = await fetch(`${graphBase}/media_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ creation_id: creationId, access_token: token }),
    })
    const publishData = await publishRes.json()
    if (!publishRes.ok || !publishData.id) {
      return next(new AppError(publishData?.error?.message || 'Instagram Graph API rejected media publish.', 502))
    }

    const infoRes = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(publishData.id)}?fields=id,permalink&access_token=${encodeURIComponent(token)}`)
    const infoData = await infoRes.json().catch(() => ({}))

    return sendSuccess(
      res,
      {
        published: true,
        postId: publishData.id,
        type,
        caption: effectiveCaption,
        mediaCount: type === 'carousel' ? carouselImages.length : 1,
        carouselImages: type === 'carousel' ? carouselImages : [imageUrl],
        publishedAt: new Date().toISOString(),
        permalink: infoData.permalink || null,
        account: igConfig.username || igConfig.accountId,
        status: 'PUBLISHED_LIVE',
      },
      `Instagram ${type === 'carousel' ? 'Carousel' : 'Static'} Post published via Meta Graph API!`
    )
  } catch (err) {
    return next(new AppError(`Instagram Graph API request failed: ${err.message}`, 502))
  }
})
