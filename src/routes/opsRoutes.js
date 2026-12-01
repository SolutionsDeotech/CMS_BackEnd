import { Router } from 'express'
import {
  getAnalyticsOverview,
  recordAnalyticsPing,
  getTrafficSources,
  getDeviceBreakdown,
  getSearchPerformance,
  getSeoHealth,
  updateSeoTaskStatus,
  getRoles,
  createRole,
  updateRolePermission,
  deleteRole,
  getActivities,
  createActivity,
  getRedirects,
  createRedirect,
  updateRedirect,
  deleteRedirect,
  subscribeNewsletter,
  unsubscribeNewsletter,
  getSubscribers,
  updateSubscriber,
  deleteSubscriber,
  getSystemHealthLogs,
} from '../controllers/opsController.js'
import { publishInstagramPost } from '../controllers/blogSetupController.js'
import { verifyToken, optionalAuth, requireAdmin, requireClientAdminOrHigher } from '../middleware/auth.js'
import validate from '../middleware/validator.js'
import { opsSchemas, themeSchemas } from '../middleware/validationSchemas.js'

export const opsRouter = Router()

// Analytics
opsRouter.get('/analytics/overview', verifyToken, getAnalyticsOverview)
opsRouter.post('/analytics/ping', recordAnalyticsPing)
opsRouter.get('/analytics/traffic-sources', verifyToken, getTrafficSources)
opsRouter.get('/analytics/devices', verifyToken, getDeviceBreakdown)

// SEO & Search Performance
opsRouter.get('/seo/performance', verifyToken, getSearchPerformance)
opsRouter.get('/seo/health', verifyToken, getSeoHealth)
opsRouter.patch('/seo/issues/:id', verifyToken, validate(opsSchemas.seoTask), updateSeoTaskStatus)

// User Roles & Permissions (Admin & Tenant Admin)
opsRouter.get('/roles', verifyToken, getRoles)
opsRouter.post('/roles', verifyToken, requireClientAdminOrHigher, createRole)
opsRouter.put('/roles/:id', verifyToken, requireClientAdminOrHigher, updateRolePermission)
opsRouter.delete('/roles/:id', verifyToken, requireClientAdminOrHigher, validate(themeSchemas.empty), deleteRole)

// Activity Log
opsRouter.get('/activity', verifyToken, getActivities)
opsRouter.post('/activity', verifyToken, requireClientAdminOrHigher, createActivity)

// Redirects Manager
opsRouter.get('/redirects', verifyToken, getRedirects)
opsRouter.post('/redirects', verifyToken, requireClientAdminOrHigher, validate(opsSchemas.redirect), createRedirect)
opsRouter.put('/redirects/:id', verifyToken, requireClientAdminOrHigher, validate(opsSchemas.redirectUpdate), updateRedirect)
opsRouter.delete('/redirects/:id', verifyToken, requireClientAdminOrHigher, validate(themeSchemas.empty), deleteRedirect)

// Newsletter
opsRouter.post('/newsletter/subscribe', validate(opsSchemas.subscribe), subscribeNewsletter)
opsRouter.post('/newsletter/unsubscribe', unsubscribeNewsletter)
opsRouter.get('/newsletter/subscribers', verifyToken, getSubscribers)
opsRouter.patch('/newsletter/subscribers/:id', verifyToken, validate(opsSchemas.subscriberUpdate), updateSubscriber)
opsRouter.delete('/newsletter/subscribers/:id', verifyToken, validate(themeSchemas.empty), deleteSubscriber)

// Instagram Publishing (Alias endpoint)
opsRouter.post('/settings/integrations/instagram/publish', verifyToken, requireClientAdminOrHigher, publishInstagramPost)

// SuperAdmin Platform Observability
opsRouter.get('/system/health', verifyToken, requireAdmin, getSystemHealthLogs)
