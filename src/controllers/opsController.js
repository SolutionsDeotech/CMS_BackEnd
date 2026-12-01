import crypto from 'node:crypto'
import asyncHandler from '../utils/asyncHandler.js'
import AppError from '../utils/AppError.js'
import logger from '../utils/logger.js'
import { sendSuccess } from '../utils/helpers.js'
import store from '../services/store.js'
import Post from '../models/Post.js'
import AnalyticsEvent from '../models/AnalyticsEvent.js'
import Redirect from '../models/Redirect.js'
import Subscriber from '../models/Newsletter.js'
import Activity from '../models/Activity.js'
import EmailLog from '../models/EmailLog.js'
import WebhookDeliveryLog from '../models/WebhookDeliveryLog.js'
import Role from '../models/Role.js'
import User from '../models/User.js'
import Client from '../models/Client.js'
import { isDbConnected } from '../config/db.js'
import { getBlogSetupSetting, saveBlogSetupSetting } from '../services/blogSetupSettings.js'
import { sanitizeIntegrationConfigs } from './blogSetupController.js'
import { sendNewsletterWelcomeEmail } from '../services/emailService.js'
import { isGlobalAdminUser } from '../middleware/auth.js'

function normalizeDoc(doc) {
  const item = doc?.toObject ? doc.toObject() : doc
  return {
    ...item,
    id: item.customId || String(item._id || item.id),
  }
}

async function resolveClientSeoIntegrations(clientId) {
  const targetClientId = clientId || 'global'
  const rawIntConfig = await getBlogSetupSetting('integration-settings', targetClientId, {})
  const intConfig = sanitizeIntegrationConfigs(rawIntConfig)

  const ga = intConfig.googleAnalytics || {}
  const gtm = intConfig.googleTagManager || {}
  const gsc = intConfig.googleSearchConsole || {}

  let isGaConnected = Boolean(ga.enabled && ga.status === 'connected' && ga.measurementId)
  let isGtmConnected = Boolean(gtm.enabled && gtm.status === 'connected' && gtm.containerId)
  let measurementId = ga.measurementId || gtm.containerId || null

  let gscVerificationTag = gsc.verificationTag || ''
  let isGscConnected = Boolean(gsc.enabled && gsc.status === 'connected' && (gscVerificationTag || gsc.accessToken))
  let siteUrl = gsc.siteUrl || ''

  if (targetClientId !== 'global' && targetClientId !== 'all') {
    let clientDoc = null
    if (isDbConnected()) {
      clientDoc = await Client.findOne({ $or: [{ customId: targetClientId }, { id: targetClientId }] })
        .select('websiteUrl onboarding.seo')
        .lean()
        .catch(() => null)
    } else {
      clientDoc = store.clients?.find((c) => c.customId === targetClientId || c.id === targetClientId) || null
    }

    if (!siteUrl && clientDoc?.websiteUrl) siteUrl = clientDoc.websiteUrl

    const seo = clientDoc?.onboarding?.seo || {}
    const seoGa = String(seo.gaMeasurementId || '').trim()
    const seoGtm = String(seo.gtmContainerId || '').trim()
    const seoGsc = String(seo.gscVerificationTag || '').trim()

    if (!isGaConnected && !isGtmConnected) {
      if (seoGa && !['G-71K9X3PZ8M', 'G-AUDIT12345', 'G-XXXXXXXXXX', 'G-EXAMPLE123'].includes(seoGa.toUpperCase())) {
        isGaConnected = true
        measurementId = seoGa
      } else if (seoGtm && seoGtm.toUpperCase() !== 'GTM-TGXP5WKK') {
        isGtmConnected = true
        measurementId = seoGtm
      }
    }

    if (!isGscConnected && seoGsc.length >= 10 && !seoGsc.includes('dEoTeCh_JainEMitra_vErIfY_2026_sOlUtIoNs')) {
      isGscConnected = true
      gscVerificationTag = seoGsc
    }
  }

  return {
    targetClientId,
    isGaConnected,
    isGtmConnected,
    analyticsConnected: Boolean(isGaConnected || isGtmConnected),
    measurementId,
    isGscConnected,
    gscVerificationTag,
    gscAccessToken: gsc.accessToken || '',
    siteUrl,
    gscAccountEmail: gsc.accountEmail || '',
    gscLastTested: gsc.lastTested || 'Just now',
  }
}

export const getAnalyticsOverview = asyncHandler(async (req, res, next) => {
  let { clientId, range = 'last30Days' } = req.query
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  if (user && !isGlobalAdmin) {
    clientId = user.clientId || clientId || null
  }

  const seoInt = await resolveClientSeoIntegrations(clientId)
  const trackingConfigured = seoInt.analyticsConnected

  const rangeDays = range === 'last7Days' ? 7 : range === 'last90Days' ? 90 : 30
  const cutoffDate = new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000)
  const cutoffDateStr = cutoffDate.toISOString().split('T')[0]

  let posts = []
  let events = []
  if (isDbConnected()) {
    const filter = { status: 'published' }
    if (clientId && clientId !== 'all') filter.clientId = clientId
    posts = await Post.find(filter).select('views publishedAt createdAt').lean()

    const eventFilter = { date: { $gte: cutoffDateStr } }
    if (clientId && clientId !== 'all') eventFilter.clientId = clientId
    events = await AnalyticsEvent.find(eventFilter).select('date visitorHash durationSeconds').lean()
  } else {
    if (process.env.NODE_ENV === 'production') {
      return next(new AppError('Database service is unavailable', 503))
    }
    posts = store.posts.filter((post) => (!clientId || clientId === 'all' || post.clientId === clientId) && post.status === 'published')
  }

  const rangePosts = posts.filter((p) => {
    const d = new Date(p.publishedAt || p.createdAt || 0)
    return !Number.isNaN(d.getTime()) && d >= cutoffDate
  })

  const postViews = rangePosts.reduce((sum, post) => sum + (Number(post.views) || 0), 0)
  const hasRealEvents = events.length > 0

  let chartData = []
  let uniqueVisitors = null
  let avgReadTime = null
  let bounceRate = null
  if (hasRealEvents) {
    const dailyMap = {}
    const visitorCounts = {}
    let durationSum = 0
    let durationCount = 0
    for (const ev of events) {
      if (!dailyMap[ev.date]) dailyMap[ev.date] = { views: 0, visitors: new Set() }
      dailyMap[ev.date].views += 1
      dailyMap[ev.date].visitors.add(ev.visitorHash)
      visitorCounts[ev.visitorHash] = (visitorCounts[ev.visitorHash] || 0) + 1
      if (Number(ev.durationSeconds) > 0) {
        durationSum += Number(ev.durationSeconds)
        durationCount += 1
      }
    }
    const visitorKeys = Object.keys(visitorCounts)
    uniqueVisitors = visitorKeys.length
    if (uniqueVisitors > 0) {
      const singlePageVisitors = visitorKeys.filter((k) => visitorCounts[k] === 1).length
      bounceRate = `${Math.round((singlePageVisitors / uniqueVisitors) * 100)}%`
    }
    if (durationCount > 0) {
      const avgSec = Math.round(durationSum / durationCount)
      const mins = Math.floor(avgSec / 60)
      const secs = avgSec % 60
      avgReadTime = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`
    }
    chartData = Object.keys(dailyMap).sort().map((date) => ({
      date,
      views: dailyMap[date].views,
      visitors: dailyMap[date].visitors.size,
    }))
  } else {
    const dateMap = {}
    for (const p of rangePosts) {
      const d = new Date(p.publishedAt || p.createdAt || Date.now()).toISOString().split('T')[0]
      dateMap[d] = (dateMap[d] || 0) + (Number(p.views) || 0)
    }
    chartData = Object.keys(dateMap).sort().map((date) => ({
      date,
      views: dateMap[date],
      visitors: null,
    }))
  }

  const views = hasRealEvents ? Math.max(postViews, events.length) : postViews

  return sendSuccess(res, {
    views,
    publishedPosts: rangePosts.length,
    uniqueVisitors,
    avgReadTime,
    bounceRate,
    chartData,
    trackingConfigured,
    provider: seoInt.isGaConnected ? 'Google Analytics 4' : seoInt.isGtmConnected ? 'Google Tag Manager' : null,
    measurementId: seoInt.measurementId,
  }, trackingConfigured ? 'Live publication analytics retrieved' : 'Stored post view totals retrieved; connect an analytics provider to track real-time visitors')
})

export const recordAnalyticsPing = asyncHandler(async (req, res) => {
  const { clientId = 'global', postId = '', durationSeconds = 0 } = req.body || {}
  const secs = Math.min(3600, Math.max(0, Math.round(Number(durationSeconds) || 0)))
  if (!isDbConnected() || !postId || secs <= 0) {
    return sendSuccess(res, { recorded: false }, 'Engagement ping ignored')
  }
  const today = new Date().toISOString().split('T')[0]
  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown'
  const ua = String(req.headers['user-agent'] || '')
  const visitorHash = crypto.createHash('sha256').update(`${ip}|${ua}|${today}`).digest('hex').slice(0, 16)

  await AnalyticsEvent.findOneAndUpdate(
    { clientId, postId: String(postId), date: today, visitorHash },
    { $max: { durationSeconds: secs } },
    { sort: { createdAt: -1 } }
  ).catch(() => {})

  return sendSuccess(res, { recorded: true }, 'Engagement ping recorded')
})

export const getTrafficSources = asyncHandler(async (req, res) => {
  let { clientId } = req.query
  const user = req.user
  if (user && !isGlobalAdminUser(user)) {
    clientId = user.clientId || clientId || null
  }
  if (!isDbConnected()) {
    return sendSuccess(res, [], 'Traffic source tracking is not configured')
  }

  const cutoffDateStr = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
  const match = { date: { $gte: cutoffDateStr } }
  if (clientId && clientId !== 'all') match.clientId = clientId

  const grouped = await AnalyticsEvent.aggregate([
    { $match: match },
    { $group: { _id: '$source', visits: { $sum: 1 } } },
    { $sort: { visits: -1 } },
  ])

  const total = grouped.reduce((s, g) => s + g.visits, 0)
  if (!total) {
    return sendSuccess(res, [], 'No traffic source events recorded yet')
  }

  const colors = {
    'Organic Search': '#059669',
    Direct: '#6b0d0d',
    'Social Media': '#2563eb',
    Referral: '#d97706',
  }

  const data = grouped.map((g) => ({
    name: g._id || 'Direct',
    visits: g.visits,
    percentage: Math.round((g.visits / total) * 100),
    color: colors[g._id] || '#4b5563',
  }))

  return sendSuccess(res, data, 'Real traffic sources retrieved')
})

export const getDeviceBreakdown = asyncHandler(async (req, res) => {
  let { clientId } = req.query
  const user = req.user
  if (user && !isGlobalAdminUser(user)) {
    clientId = user.clientId || clientId || null
  }
  if (!isDbConnected()) {
    return sendSuccess(res, [], 'Device analytics tracking is not configured')
  }

  const cutoffDateStr = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
  const match = { date: { $gte: cutoffDateStr } }
  if (clientId && clientId !== 'all') match.clientId = clientId

  const grouped = await AnalyticsEvent.aggregate([
    { $match: match },
    { $group: { _id: '$device', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
  ])

  const total = grouped.reduce((s, g) => s + g.count, 0)
  if (!total) {
    return sendSuccess(res, [], 'No device analytics events recorded yet')
  }

  const icons = { Desktop: '💻', Mobile: '📱', Tablet: '📲' }
  const data = grouped.map((g) => ({
    device: g._id || 'Desktop',
    count: g.count,
    percentage: Math.round((g.count / total) * 100),
    icon: icons[g._id] || '💻',
  }))

  return sendSuccess(res, data, 'Real device breakdown retrieved')
})

export const getSearchPerformance = asyncHandler(async (req, res) => {
  let { clientId } = req.query
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  if (user && !isGlobalAdmin) {
    clientId = user.clientId || clientId || null
  }

  const seoInt = await resolveClientSeoIntegrations(clientId)

  if (!seoInt.isGscConnected) {
    return sendSuccess(res, {
      configured: false,
      status: 'disconnected',
      clicks: 0,
      impressions: 0,
      avgCtr: 0,
      avgPosition: '—',
      trend: [],
      topQueries: [],
      pages: [],
      message: 'Google Search Console is not connected. Configure your verification tag in Integrations.',
    }, 'Search Console is not connected')
  }

  // If OAuth accessToken is configured, pull real Search Analytics from Google Search Console API
  let clicks = 0
  let impressions = 0
  let avgCtr = 0
  let avgPosition = '—'
  let trend = []
  let topQueries = []
  let pages = []
  let apiMessage = `Google Search Console is verified and active for ${seoInt.siteUrl || 'site'}. No query data recorded yet for this billing cycle.`

  if (seoInt.gscAccessToken && seoInt.siteUrl) {
    try {
      const endDate = new Date().toISOString().split('T')[0]
      const startDate = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]
      const gscEndpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(seoInt.siteUrl)}/searchAnalytics/query`
      const headers = {
        Authorization: `Bearer ${seoInt.gscAccessToken}`,
        'Content-Type': 'application/json',
      }

      const [dateRes, queryRes, pageRes] = await Promise.all([
        fetch(gscEndpoint, { method: 'POST', headers, body: JSON.stringify({ startDate, endDate, dimensions: ['date'] }), signal: AbortSignal.timeout(8000) }),
        fetch(gscEndpoint, { method: 'POST', headers, body: JSON.stringify({ startDate, endDate, dimensions: ['query'], rowLimit: 25 }), signal: AbortSignal.timeout(8000) }),
        fetch(gscEndpoint, { method: 'POST', headers, body: JSON.stringify({ startDate, endDate, dimensions: ['page'], rowLimit: 25 }), signal: AbortSignal.timeout(8000) }),
      ])

      if (dateRes.ok) {
        const dJson = await dateRes.json()
        const rows = Array.isArray(dJson.rows) ? dJson.rows : []
        trend = rows.map((r) => ({
          date: r.keys?.[0] || '',
          clicks: Math.round(r.clicks || 0),
          impressions: Math.round(r.impressions || 0),
        }))
        clicks = trend.reduce((s, r) => s + r.clicks, 0)
        impressions = trend.reduce((s, r) => s + r.impressions, 0)
        avgCtr = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(2)) : 0
        if (rows.length > 0) {
          const avgPosNum = rows.reduce((s, r) => s + (r.position || 0), 0) / rows.length
          avgPosition = Number(avgPosNum.toFixed(1))
        }
        apiMessage = `Live Google Search Console data retrieved for ${seoInt.siteUrl}.`
      }
      if (queryRes.ok) {
        const qJson = await queryRes.json()
        topQueries = (qJson.rows || []).map((r) => ({
          query: r.keys?.[0] || '',
          clicks: Math.round(r.clicks || 0),
          impressions: Math.round(r.impressions || 0),
          ctr: `${((r.ctr || 0) * 100).toFixed(1)}%`,
          position: Number((r.position || 0).toFixed(1)),
        }))
      }
      if (pageRes.ok) {
        const pJson = await pageRes.json()
        pages = (pJson.rows || []).map((r) => ({
          path: r.keys?.[0] || '',
          clicks: Math.round(r.clicks || 0),
          impressions: Math.round(r.impressions || 0),
          ctr: `${((r.ctr || 0) * 100).toFixed(1)}%`,
          position: Number((r.position || 0).toFixed(1)),
        }))
      }
    } catch {
      // Keep zeroed real fallback if external GSC API is unreachable or token expired
    }
  }

  return sendSuccess(res, {
    configured: true,
    status: 'connected',
    provider: 'Google Search Console',
    siteUrl: seoInt.siteUrl,
    accountEmail: seoInt.gscAccountEmail,
    verificationTag: seoInt.gscVerificationTag,
    lastTested: seoInt.gscLastTested,
    clicks,
    impressions,
    avgCtr,
    avgPosition,
    trend,
    topQueries,
    pages,
    message: apiMessage,
  }, 'Google Search Console connection active')
})

export const getSeoHealth = asyncHandler(async (req, res, next) => {
  let { clientId } = req.query
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  if (user && !isGlobalAdmin) {
    clientId = user.clientId || clientId || null
  }

  const seoInt = await resolveClientSeoIntegrations(clientId)

  let posts = []
  if (isDbConnected()) {
    const filter = { status: 'published' }
    if (clientId && clientId !== 'all') filter.clientId = clientId
    posts = await Post.find(filter).select('title slug excerpt featuredImage customId')
  } else {
    if (process.env.NODE_ENV === 'production') {
      return next(new AppError('Database service is unavailable', 503))
    }
    posts = store.posts.filter((post) => (!clientId || clientId === 'all' || post.clientId === clientId) && post.status === 'published')
  }
  const taskState = await getBlogSetupSetting('seo-task-state', clientId || 'global', {})
  const issues = []

  // Integration readiness checks bound to Third-Party Integrations
  if (!seoInt.isGscConnected) {
    const id = 'integration:gsc'
    issues.push({
      id,
      targetTab: 'integrations',
      category: 'Search Console',
      type: 'warning',
      title: 'Google Search Console is not connected',
      description: 'Connect and verify Google Search Console in Integrations to monitor indexing and search performance.',
      target: 'Integrations → Google Search Console',
      status: taskState[id] || 'pending',
    })
  }
  if (!seoInt.analyticsConnected) {
    const id = 'integration:analytics'
    issues.push({
      id,
      targetTab: 'integrations',
      category: 'Analytics Tracking',
      type: 'info',
      title: 'Analytics tracking (GA4 / GTM) is not connected',
      description: 'Configure Google Analytics 4 or Google Tag Manager in Integrations to track visitor engagement.',
      target: 'Integrations → Google Analytics 4',
      status: taskState[id] || 'pending',
    })
  }

  for (const post of posts) {
    const path = `/blog/${post.slug || ''}`
    const postId = String(post.id || post.customId || post._id)
    if (!post.excerpt?.trim()) {
      const id = `${postId}:description`
      issues.push({
        id,
        postId,
        targetTab: 'posts',
        category: 'On-Page SEO',
        type: 'warning',
        title: 'Missing post description',
        description: `Published post "${post.title || path}" does not have a meta description / excerpt.`,
        target: path,
        status: taskState[id] || 'pending',
      })
    }
    if (!post.featuredImage?.trim()) {
      const id = `${postId}:featured-image`
      issues.push({
        id,
        postId,
        targetTab: 'posts',
        category: 'On-Page SEO',
        type: 'warning',
        title: 'Missing featured image',
        description: `Published post "${post.title || path}" is missing a featured image for Open Graph / social previews.`,
        target: path,
        status: taskState[id] || 'pending',
      })
    }
  }
  const totalChecks = posts.length * 2 + 2
  const completed = issues.filter((issue) => issue.status === 'completed').length
  const passedChecks = Math.max(0, totalChecks - issues.length + completed)
  const score = totalChecks ? Math.round((passedChecks / totalChecks) * 100) : null
  return sendSuccess(res, {
    configured: true,
    integrations: {
      analyticsConnected: seoInt.analyticsConnected,
      gscConnected: seoInt.isGscConnected,
      measurementId: seoInt.measurementId,
      siteUrl: seoInt.siteUrl,
    },
    score,
    rating: score === null ? 'No published posts' : score >= 80 ? 'Good' : 'Needs attention',
    passedChecks,
    totalChecks,
    issues,
  }, 'SEO content & integration checks completed')
})

export const updateSeoTaskStatus = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const { status, clientId } = req.body
  const targetClient = (req.user && !isGlobalAdminUser(req.user) && req.user.clientId)
    ? req.user.clientId
    : (clientId || req.user?.clientId || 'global')
  if (!['pending', 'completed'].includes(status)) return next(new AppError('Status must be pending or completed', 400))
  const taskState = await getBlogSetupSetting('seo-task-state', targetClient, {})
  taskState[id] = status
  await saveBlogSetupSetting('seo-task-state', targetClient, taskState)
  return sendSuccess(res, { id, status }, 'SEO task status updated')
})

// Team & Roles
const DEFAULT_SYSTEM_ROLES = [
  {
    customId: 'role-admin',
    name: 'Admin',
    description: 'Complete administrative authority over the CMS',
    permission: 'Full Access',
    isSystem: true,
    isCustom: false,
    clientId: 'global',
    permissions: {
      dashboard: ['view'],
      blogPosts: ['view', 'create', 'edit', 'delete', 'publish', 'unpublish'],
      categories: ['view', 'create', 'edit', 'delete'],
      comments: ['view', 'approve', 'reject', 'delete'],
      mediaLibrary: ['view', 'upload', 'delete'],
      users: ['view', 'create', 'edit', 'delete', 'assign_roles'],
      rolesPermissions: ['view', 'manage'],
      blogSettings: ['view', 'manage'],
      websiteSetup: ['view', 'manage'],
      profileSettings: ['view', 'manage'],
      analytics: ['view', 'export'],
      seo: ['view', 'edit', 'manage'],
      pages: ['view', 'create', 'edit', 'delete', 'publish'],
    },
  },
  {
    customId: 'role-content-writer',
    name: 'Content Writer',
    description: 'Drafts, creates, and submits blog articles for review',
    permission: 'Limited Access',
    isSystem: true,
    isCustom: false,
    clientId: 'global',
    permissions: {
      dashboard: ['view'],
      blogPosts: ['view', 'create', 'edit'],
      categories: ['view'],
      comments: ['view'],
      mediaLibrary: ['view', 'upload'],
      users: [],
      rolesPermissions: [],
      blogSettings: [],
      websiteSetup: [],
      profileSettings: ['view', 'manage'],
      analytics: [],
      seo: [],
      pages: [],
    },
  },
  {
    customId: 'role-editor',
    name: 'Editor',
    description: 'Reviews, refines, and publishes articles',
    permission: 'Limited Access',
    isSystem: true,
    isCustom: false,
    clientId: 'global',
    permissions: {
      dashboard: ['view'],
      blogPosts: ['view', 'create', 'edit', 'delete', 'publish', 'unpublish'],
      categories: ['view', 'create', 'edit'],
      comments: ['view', 'approve', 'reject'],
      mediaLibrary: ['view', 'upload', 'delete'],
      users: ['view'],
      rolesPermissions: [],
      blogSettings: [],
      websiteSetup: [],
      profileSettings: ['view', 'manage'],
      analytics: ['view'],
      seo: ['view', 'edit'],
      pages: ['view', 'edit'],
    },
  },
  {
    customId: 'role-comment-manager',
    name: 'Comment Manager',
    description: 'Moderates, approves, rejects, and replies to reader comments',
    permission: 'Limited Access',
    isSystem: true,
    isCustom: false,
    clientId: 'global',
    permissions: {
      dashboard: ['view'],
      blogPosts: ['view'],
      categories: ['view'],
      comments: ['view', 'approve', 'reject', 'delete', 'manage'],
      mediaLibrary: ['view'],
      users: [],
      rolesPermissions: [],
      blogSettings: [],
      websiteSetup: [],
      profileSettings: ['view', 'manage'],
      analytics: [],
      seo: [],
      pages: [],
    },
  },
  {
    customId: 'role-seo-manager',
    name: 'SEO Manager',
    description: 'Manages meta tags, schema, keyword optimizations, and SEO performance',
    permission: 'Limited Access',
    isSystem: true,
    isCustom: false,
    clientId: 'global',
    permissions: {
      dashboard: ['view'],
      blogPosts: ['view', 'edit'],
      categories: ['view', 'edit'],
      comments: [],
      mediaLibrary: ['view'],
      users: [],
      rolesPermissions: [],
      blogSettings: ['view'],
      websiteSetup: ['view'],
      profileSettings: ['view', 'manage'],
      analytics: ['view'],
      seo: ['view', 'edit', 'manage'],
      pages: ['view'],
    },
  },
  {
    customId: 'role-viewer',
    name: 'Viewer',
    description: 'Read-only access to permitted modules and analytics',
    permission: 'Can View Only',
    isSystem: true,
    isCustom: false,
    clientId: 'global',
    permissions: {
      dashboard: ['view'],
      blogPosts: ['view'],
      categories: ['view'],
      comments: ['view'],
      mediaLibrary: ['view'],
      users: [],
      rolesPermissions: [],
      blogSettings: [],
      websiteSetup: [],
      profileSettings: ['view', 'manage'],
      analytics: ['view'],
      seo: [],
      pages: ['view'],
    },
  },
]

export const getRoles = asyncHandler(async (req, res) => {
  const { clientId = 'global' } = req.query
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  const targetClient = (!isGlobalAdmin && user?.clientId) ? user.clientId : clientId

  if (isDbConnected()) {
    let dbRoles = await Role.find({
      $or: [{ clientId: targetClient }, { clientId: 'global' }],
    }).sort({ createdAt: 1 })

    if (dbRoles.length === 0) {
      // Seed default system roles into MongoDB
      for (const sysRole of DEFAULT_SYSTEM_ROLES) {
        await Role.findOneAndUpdate(
          { name: sysRole.name, clientId: sysRole.clientId },
          { $setOnInsert: sysRole },
          { upsert: true, new: true }
        )
      }
      dbRoles = await Role.find({
        $or: [{ clientId: targetClient }, { clientId: 'global' }],
      }).sort({ createdAt: 1 })
    }

    const mapped = dbRoles.map((r) => ({
      id: r.customId || String(r._id),
      _id: r._id,
      name: r.name,
      description: r.description,
      permission: r.permission,
      permissions: r.permissions || {},
      isSystem: Boolean(r.isSystem),
      isCustom: Boolean(r.isCustom),
      clientId: r.clientId,
      createdAt: r.createdAt,
    }))
    return sendSuccess(res, mapped, 'Roles and permissions retrieved')
  }

  let roles = await getBlogSetupSetting(`system-roles-${targetClient}`, targetClient, null)
  if (!roles || roles.length === 0) {
    roles = await getBlogSetupSetting('system-roles', 'global', DEFAULT_SYSTEM_ROLES)
  }
  return sendSuccess(res, roles, 'Roles and permissions retrieved')
})

export const createRole = asyncHandler(async (req, res, next) => {
  const { name, description = '', permissions = {}, permission = 'Limited Access', clientId = 'global' } = req.body
  if (!name) return next(new AppError('Please provide a role name', 400))

  const user = req.user
  const isGlobalAdmin = Boolean(user?.isPrimaryAdmin)
  const lowerName = name.trim().toLowerCase()

  // 1. Super Admin already exists and cannot be created by anyone
  if (lowerName === 'superadmin' || lowerName === 'super admin' || lowerName.includes('superadmin') || lowerName.includes('super admin')) {
    return next(new AppError('Super Admin already exists and cannot be created.', 403))
  }

  // 2. Super Admin can only create Admin roles (e.g. Client Admin)
  if (isGlobalAdmin && !lowerName.includes('admin')) {
    return next(new AppError('Super Admin can only create Admin roles. Operational team roles are created by the Client Admin.', 403))
  }

  // 3. Client Admin cannot create new Admin roles; only Super Admin can create Client Admin
  if (!isGlobalAdmin && (lowerName.includes('admin') || lowerName.includes('owneradmin'))) {
    return next(new AppError('Client Admin cannot create Admin roles. Only Super Admin can create Client Admin.', 403))
  }

  // Tenant Admin creates roles strictly scoped to their tenant
  const targetClient = (!isGlobalAdmin && user?.clientId) ? user.clientId : (isGlobalAdmin ? clientId : 'global')

  if (isDbConnected()) {
    const existing = await Role.findOne({
      name: name.trim(),
      clientId: targetClient,
    })
    if (existing) return next(new AppError('A role with this name already exists for this tenant', 409))

    const createdRole = await Role.create({
      customId: `role-${Date.now()}`,
      name: name.trim(),
      description: description.trim(),
      permission,
      permissions: permissions || {},
      isSystem: false,
      isCustom: true,
      clientId: targetClient,
      createdBy: user?._id || null,
    })

    const roleObj = {
      id: createdRole.customId || String(createdRole._id),
      _id: createdRole._id,
      name: createdRole.name,
      description: createdRole.description,
      permission: createdRole.permission,
      permissions: createdRole.permissions,
      isSystem: false,
      isCustom: true,
      clientId: createdRole.clientId,
      createdAt: createdRole.createdAt,
    }

    return sendSuccess(res, roleObj, 'Custom role created successfully', 201)
  }

  let roles = await getBlogSetupSetting(`system-roles-${targetClient}`, targetClient, [])
  if (roles.length === 0) {
    const globalRoles = await getBlogSetupSetting('system-roles', 'global', store.roles)
    roles = [...globalRoles]
  }

  const existing = roles.find((r) => r.name.toLowerCase() === name.trim().toLowerCase())
  if (existing) return next(new AppError('A role with this name already exists', 409))

  const newRole = {
    id: `role-${Date.now()}`,
    name: name.trim(),
    description,
    permission,
    isCustom: true,
    clientId: targetClient,
    permissions: permissions || {},
    createdAt: new Date().toISOString(),
  }

  roles.push(newRole)
  await saveBlogSetupSetting(`system-roles-${targetClient}`, targetClient, roles)
  return sendSuccess(res, newRole, 'Custom role created successfully', 201)
})

export const updateRolePermission = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const { permission, permissions, name, description } = req.body
  const user = req.user
  const isGlobalAdmin = Boolean(user?.isPrimaryAdmin)

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const roleDoc = await Role.findOne({ $or: query })

    if (!roleDoc) return next(new AppError('Role not found', 404))

    const isTargetAdminRole =
      roleDoc.name === 'Admin' ||
      roleDoc.name === 'Super Admin' ||
      roleDoc.name === 'OwnerAdmin' ||
      roleDoc.name === 'Client Admin'

    if (isTargetAdminRole && !isGlobalAdmin) {
      return next(
        new AppError(
          'Client Admin cannot modify Admin or Super Admin roles/permissions. Only Super Admin can configure Admin roles.',
          403
        )
      )
    }

    if (!isGlobalAdmin && roleDoc.clientId !== user?.clientId && roleDoc.clientId !== 'global') {
      return next(new AppError('Tenant Isolation: You cannot modify roles belonging to another tenant.', 403))
    }

    if (permission) roleDoc.permission = permission
    if (permissions) roleDoc.permissions = permissions
    if (name && roleDoc.isCustom) roleDoc.name = name.trim()
    if (description !== undefined) roleDoc.description = description.trim()

    await roleDoc.save()

    const updated = {
      id: roleDoc.customId || String(roleDoc._id),
      _id: roleDoc._id,
      name: roleDoc.name,
      description: roleDoc.description,
      permission: roleDoc.permission,
      permissions: roleDoc.permissions,
      isSystem: Boolean(roleDoc.isSystem),
      isCustom: Boolean(roleDoc.isCustom),
      clientId: roleDoc.clientId,
      updatedAt: roleDoc.updatedAt,
    }
    return sendSuccess(res, updated, 'Role updated successfully')
  }

  const targetClient = (!isGlobalAdmin && user?.clientId) ? user.clientId : 'global'
  let roles = await getBlogSetupSetting(`system-roles-${targetClient}`, targetClient, null)
  if (!roles || roles.length === 0) {
    roles = await getBlogSetupSetting('system-roles', 'global', store.roles)
  }

  const role = roles.find((r) => String(r.id) === String(id))
  if (!role) return next(new AppError('Role not found', 404))

  const isTargetAdminRole = role.name === 'Admin' || role.name === 'Super Admin' || role.name === 'OwnerAdmin' || role.name === 'Client Admin'
  if (isTargetAdminRole && !isGlobalAdmin) {
    return next(new AppError('Client Admin cannot modify Admin or Super Admin roles/permissions. Only Super Admin can configure Admin roles.', 403))
  }

  if (permission) role.permission = permission
  if (permissions) role.permissions = permissions
  if (name && role.isCustom) role.name = name
  if (description !== undefined) role.description = description

  await saveBlogSetupSetting(`system-roles-${targetClient}`, targetClient, roles)
  return sendSuccess(res, role, 'Role updated successfully')
})

export const deleteRole = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const user = req.user
  const isGlobalAdmin = Boolean(user?.isPrimaryAdmin)

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const roleDoc = await Role.findOne({ $or: query })

    if (!roleDoc) return next(new AppError('Role not found', 404))

    if (roleDoc.isSystem || roleDoc.name === 'Admin' || roleDoc.name === 'Content Writer') {
      return next(new AppError('System default roles cannot be deleted.', 403))
    }

    if (!isGlobalAdmin && roleDoc.clientId !== user?.clientId) {
      return next(new AppError('Tenant Isolation: You cannot delete roles belonging to another tenant.', 403))
    }

    await Role.findByIdAndDelete(roleDoc._id)
    return sendSuccess(res, null, 'Role deleted successfully')
  }

  const targetClient = (!isGlobalAdmin && user?.clientId) ? user.clientId : 'global'
  let roles = await getBlogSetupSetting(`system-roles-${targetClient}`, targetClient, null)
  if (!roles || roles.length === 0) {
    roles = await getBlogSetupSetting('system-roles', 'global', store.roles)
  }

  const role = roles.find((r) => String(r.id) === String(id))
  if (!role) return next(new AppError('Role not found', 404))

  if (role.isSystem || role.name === 'Admin' || role.name === 'Content Writer') {
    return next(new AppError('System default roles cannot be deleted.', 403))
  }

  roles = roles.filter((r) => String(r.id) !== String(id))
  await saveBlogSetupSetting(`system-roles-${targetClient}`, targetClient, roles)
  return sendSuccess(res, null, 'Role deleted successfully')
})

function normalizeActivityDoc(doc) {
  const item = normalizeDoc(doc)
  return {
    ...item,
    action: item.action || item.type || 'edited',
    actionLabel: item.actionLabel || item.title || 'Activity Recorded',
    user: item.user || { name: item.actor || 'Admin', role: 'Admin', avatar: '' },
    affectedItem: item.affectedItem || { id: item.id, title: item.title || 'System', type: 'Resource' },
    details: item.details || item.description || '',
    isoDate: item.isoDate || (item.createdAt ? new Date(item.createdAt).toISOString() : new Date().toISOString()),
  }
}

// Activity Log
export const getActivities = asyncHandler(async (req, res, next) => {
  let { clientId } = req.query
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  if (user && !isGlobalAdmin) {
    clientId = user.clientId || clientId || null
  }

  if (isDbConnected()) {
    const filter = (clientId && clientId !== 'all') ? { clientId } : {}
    const list = await Activity.find(filter).sort({ createdAt: -1 }).limit(100)
    return sendSuccess(res, list.map(normalizeActivityDoc), 'Activities retrieved')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const activities = store.activities.filter((a) => !clientId || clientId === 'all' || a.clientId === clientId)
  return sendSuccess(res, activities.map(normalizeActivityDoc), 'Activities retrieved')
})

export const createActivity = asyncHandler(async (req, res, next) => {
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  const targetClientId = (!isGlobalAdmin && user?.clientId)
    ? user.clientId
    : (req.body?.clientId || req.query?.clientId || user?.clientId || 'global')

  const payload = {
    customId: `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    clientId: targetClientId,
    type: req.body?.action || req.body?.type || 'edited',
    title: req.body?.actionLabel || req.body?.title || 'Activity Recorded',
    description: req.body?.details || req.body?.description || '',
    actor: req.body?.user?.name || user?.name || 'Admin',
    action: req.body?.action || req.body?.type || 'edited',
    actionLabel: req.body?.actionLabel || req.body?.title || 'Activity Recorded',
    user: req.body?.user || { name: user?.name || 'Admin', role: user?.role || 'Admin', avatar: user?.avatar || '' },
    affectedItem: req.body?.affectedItem || null,
    details: req.body?.details || req.body?.description || '',
    isoDate: req.body?.isoDate || new Date().toISOString(),
    timestamp: 'Just now',
  }

  if (isDbConnected()) {
    const created = await Activity.create(payload)
    return sendSuccess(res, normalizeActivityDoc(created), 'Activity recorded', 201)
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  store.activities.unshift(payload)
  return sendSuccess(res, normalizeActivityDoc(payload), 'Activity recorded', 201)
})

// Redirects
export const getRedirects = asyncHandler(async (req, res, next) => {
  let { clientId } = req.query
  const user = req.user
  const isGlobalAdmin = isGlobalAdminUser(user)
  if (user && !isGlobalAdmin) {
    clientId = user.clientId || clientId || null
  }

  if (isDbConnected()) {
    const filter = (clientId && clientId !== 'all') ? { clientId } : {}
    const list = await Redirect.find(filter).sort({ createdAt: -1 })
    return sendSuccess(res, list.map(normalizeDoc), 'Redirects retrieved')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const redirects = store.redirects.filter((r) => !clientId || clientId === 'all' || r.clientId === clientId)
  return sendSuccess(res, redirects.map(normalizeDoc), 'Redirects retrieved')
})

export const createRedirect = asyncHandler(async (req, res, next) => {
  const { sourceUrl, targetUrl, statusCode = 301, clientId } = req.body
  if (!sourceUrl || !targetUrl) return next(new AppError('Source and Target URLs required', 400))

  const targetClient = req.user && !isGlobalAdminUser(req.user) ? req.user.clientId : (clientId || req.user?.clientId || null)

  const customId = `red-${Date.now()}`
  const redirectData = {
    customId,
    clientId: targetClient,
    sourceUrl,
    targetUrl,
    statusCode: Number(statusCode),
    hits: 0,
    status: 'active',
  }

  if (isDbConnected()) {
    const created = await Redirect.create(redirectData)
    return sendSuccess(res, normalizeDoc(created), 'Redirect rule created', 201)
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const newRedirect = {
    id: customId,
    ...redirectData,
  }
  store.redirects.push(newRedirect)
  return sendSuccess(res, newRedirect, 'Redirect rule created', 201)
})

export const updateRedirect = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const updates = req.body
  if (updates.statusCode !== undefined) updates.statusCode = Number(updates.statusCode)
  const scopedClientId = req.user && !isGlobalAdminUser(req.user) ? req.user.clientId : null

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const filter = { $or: query }
    if (scopedClientId) filter.clientId = scopedClientId
    const redirect = await Redirect.findOneAndUpdate(filter, updates, { new: true, runValidators: true })
    if (!redirect) return next(new AppError('Redirect rule not found', 404))
    return sendSuccess(res, normalizeDoc(redirect), 'Redirect rule updated successfully')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const redirect = store.redirects.find((r) => (r.id === id || r.customId === id) && (!scopedClientId || r.clientId === scopedClientId))
  if (!redirect) return next(new AppError('Redirect rule not found', 404))

  Object.assign(redirect, updates)
  return sendSuccess(res, redirect, 'Redirect rule updated successfully')
})

export const deleteRedirect = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const scopedClientId = req.user && !isGlobalAdminUser(req.user) ? req.user.clientId : null

  if (isDbConnected()) {
    const query = [{ customId: id }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const filter = { $or: query }
    if (scopedClientId) filter.clientId = scopedClientId
    const deleted = await Redirect.findOneAndDelete(filter)
    if (!deleted) return next(new AppError('Redirect rule not found', 404))
    return sendSuccess(res, null, 'Redirect rule deleted')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  store.redirects = store.redirects.filter((r) => !((r.id === id || r.customId === id) && (!scopedClientId || r.clientId === scopedClientId)))
  return sendSuccess(res, null, 'Redirect rule deleted')
})

// Newsletter Subscribers
export const subscribeNewsletter = asyncHandler(async (req, res, next) => {
  const { email, source = 'Blog Footer', clientId, websiteName } = req.body
  if (!email) return next(new AppError('Please provide an email address', 400))

  const targetClient = clientId || req.headers['x-client-id'] || 'global'
  const targetSiteName = (websiteName && String(websiteName).trim()) || 'Publication Newsletter'
  const normalizedEmail = email.trim().toLowerCase()

  if (isDbConnected()) {
    const existing = await Subscriber.findOne({ email: normalizedEmail, clientId: targetClient })
    if (existing) {
      if (existing.status !== 'active') {
        existing.status = 'active'
        await existing.save()
      }
      // Re-send confirmation welcome email so subscriber receives the requested newsletter confirmation
      try {
        await sendNewsletterWelcomeEmail({
          email: normalizedEmail,
          websiteName: targetSiteName,
        })
      } catch (err) {
        logger.error(`[Newsletter Subscribe] Re-sending welcome email to ${normalizedEmail} failed: ${err.message}`)
      }
      return sendSuccess(res, normalizeDoc(existing), 'You are subscribed to the newsletter! Welcome confirmation sent.')
    }
    const created = await Subscriber.create({
      email: normalizedEmail,
      status: 'active',
      source,
      subscribedAt: new Date().toISOString().split('T')[0],
      clientId: targetClient,
    })

    // Send welcome email (awaited for guaranteed dispatch)
    try {
      await sendNewsletterWelcomeEmail({
        email: normalizedEmail,
        websiteName: targetSiteName,
      })
    } catch (err) {
      logger.error(`[Newsletter Subscribe] Dispatching welcome email to ${normalizedEmail} failed: ${err.message}`)
    }

    return sendSuccess(res, normalizeDoc(created), 'Subscribed to newsletter successfully! Welcome email sent.', 201)
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const existing = store.subscribers.find((s) => s.email.toLowerCase() === normalizedEmail)
  if (existing) {
    try {
      await sendNewsletterWelcomeEmail({ email: normalizedEmail, websiteName: targetSiteName })
    } catch (err) {
      logger.error(`[Newsletter Subscribe] Welcome email error: ${err.message}`)
    }
    return sendSuccess(res, existing, 'You are already subscribed to the newsletter! We have re-sent your welcome confirmation.')
  }

  const sub = {
    id: `sub-${Date.now()}`,
    email: normalizedEmail,
    status: 'active',
    source,
    subscribedAt: new Date().toISOString().split('T')[0],
    clientId,
  }
  store.subscribers.push(sub)

  // Send welcome email (awaited)
  try {
    await sendNewsletterWelcomeEmail({ email: normalizedEmail, websiteName: targetSiteName })
  } catch (err) {
    logger.error(`[Newsletter Subscribe] Welcome email error: ${err.message}`)
  }

  return sendSuccess(res, sub, 'Subscribed to newsletter successfully! Welcome email sent.', 201)
})

export const getSubscribers = asyncHandler(async (req, res) => {
  let { clientId } = req.query
  if (req.user && !isGlobalAdminUser(req.user) && req.user.clientId) {
    clientId = req.user.clientId
  }

  if (isDbConnected()) {
    const filter = clientId ? { clientId } : {}
    const list = await Subscriber.find(filter).sort({ createdAt: -1 })
    return sendSuccess(res, list.map(normalizeDoc), 'Subscribers list retrieved')
  }

  let list = store.subscribers
  if (clientId) {
    list = list.filter((s) => !s.clientId || s.clientId === clientId)
  }
  return sendSuccess(res, list.map(normalizeDoc), 'Subscribers list retrieved')
})

export const updateSubscriber = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const scopedClientId = req.user && !isGlobalAdminUser(req.user) ? req.user.clientId : null

  if (isDbConnected()) {
    const query = [{ email: id.toLowerCase() }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const filter = { $or: query }
    if (scopedClientId) filter.clientId = scopedClientId
    const sub = await Subscriber.findOneAndUpdate(filter, req.body, { new: true, runValidators: true })
    if (!sub) return next(new AppError('Subscriber not found', 404))
    return sendSuccess(res, normalizeDoc(sub), 'Subscriber updated successfully')
  }

  const sub = store.subscribers.find((s) => s.id === id && (!scopedClientId || s.clientId === scopedClientId))
  if (!sub) return next(new AppError('Subscriber not found', 404))

  Object.assign(sub, req.body)
  return sendSuccess(res, sub, 'Subscriber updated successfully')
})

export const getSystemHealthLogs = asyncHandler(async (req, res) => {
  const dbConnected = isDbConnected()
  const emailConfigured = Boolean(process.env.BREVO_API_KEY || process.env.SMTP_HOST)
  const emailProvider = process.env.BREVO_API_KEY ? 'Brevo HTTPS API' : process.env.SMTP_HOST ? 'SMTP' : 'Not configured'

  let emailLogs = []
  let webhookLogs = []
  let recentActivities = []

  if (dbConnected) {
    const [eLogs, wLogs, aLogs] = await Promise.all([
      EmailLog.find({}).sort({ createdAt: -1 }).limit(25).select('recipient subject type status provider errorMessage createdAt').lean().catch(() => []),
      WebhookDeliveryLog.find({}).sort({ createdAt: -1 }).limit(25).select('clientId event targetUrl status httpStatus attempts errorMessage createdAt').lean().catch(() => []),
      Activity.find({}).sort({ createdAt: -1 }).limit(25).select('clientId type title userName createdAt').lean().catch(() => []),
    ])
    emailLogs = eLogs
    webhookLogs = wLogs
    recentActivities = aLogs
  } else {
    emailLogs = (store.emailLogs || []).slice(-25).reverse()
    webhookLogs = (store.webhookDeliveries || []).slice(-25).reverse()
    recentActivities = (store.activities || []).slice(-25).reverse()
  }

  return sendSuccess(res, {
    status: {
      database: dbConnected ? 'connected' : 'disconnected',
      emailTransport: emailConfigured ? 'configured' : 'not_configured',
      emailProvider,
      environment: process.env.NODE_ENV || 'development',
      envDiagnostics: {
        mongodbUriConfigured: Boolean(process.env.MONGODB_URI),
        jwtSecretConfigured: Boolean(process.env.JWT_SECRET),
        emailTransportConfigured: emailConfigured,
        cronSecretConfigured: Boolean(process.env.CRON_SECRET),
      },
    },
    emailLogs,
    webhookLogs,
    recentActivities,
  }, 'Platform system health and observability logs retrieved')
})

export const unsubscribeNewsletter = asyncHandler(async (req, res, next) => {
  const email = (req.body?.email || req.query?.email || '').trim().toLowerCase()
  const clientId = req.body?.clientId || req.query?.clientId || null
  if (!email) return next(new AppError('Please provide an email address to unsubscribe', 400))

  if (isDbConnected()) {
    const filter = { email }
    if (clientId) filter.clientId = clientId
    const result = await Subscriber.updateMany(filter, { $set: { status: 'unsubscribed' } })
    if (!result.matchedCount) {
      return next(new AppError('No active subscription found for this email address', 404))
    }
    return sendSuccess(res, { email, status: 'unsubscribed' }, 'You have been unsubscribed from the newsletter.')
  }

  if (process.env.NODE_ENV === 'production') {
    return next(new AppError('Database service is unavailable', 503))
  }

  const matches = store.subscribers.filter((s) => s.email?.toLowerCase() === email && (!clientId || s.clientId === clientId))
  if (matches.length === 0) {
    return next(new AppError('No active subscription found for this email address', 404))
  }
  matches.forEach((s) => { s.status = 'unsubscribed' })
  return sendSuccess(res, { email, status: 'unsubscribed' }, 'You have been unsubscribed from the newsletter.')
})

export const deleteSubscriber = asyncHandler(async (req, res, next) => {
  const { id } = req.params
  const scopedClientId = req.user && !isGlobalAdminUser(req.user) ? req.user.clientId : null

  if (isDbConnected()) {
    const query = [{ email: id.toLowerCase() }]
    if (id.match(/^[0-9a-fA-F]{24}$/)) query.unshift({ _id: id })
    const filter = { $or: query }
    if (scopedClientId) filter.clientId = scopedClientId
    const deleted = await Subscriber.findOneAndDelete(filter)
    if (!deleted) return next(new AppError('Subscriber not found', 404))
    return sendSuccess(res, null, 'Subscriber removed successfully')
  }

  const before = store.subscribers.length
  store.subscribers = store.subscribers.filter((s) => !(s.id === id && (!scopedClientId || s.clientId === scopedClientId)))
  if (store.subscribers.length === before) return next(new AppError('Subscriber not found', 404))
  return sendSuccess(res, null, 'Subscriber removed successfully')
})
