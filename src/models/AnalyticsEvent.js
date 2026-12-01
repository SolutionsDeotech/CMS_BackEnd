import mongoose from 'mongoose'

const analyticsEventSchema = new mongoose.Schema(
  {
    clientId: { type: String, required: true, index: true },
    postId: { type: String, required: true, index: true },
    date: { type: String, required: true, index: true }, // YYYY-MM-DD
    visitorHash: { type: String, required: true, index: true },
    source: {
      type: String,
      enum: ['Organic Search', 'Direct', 'Social Media', 'Referral'],
      default: 'Direct',
    },
    device: {
      type: String,
      enum: ['Desktop', 'Mobile', 'Tablet'],
      default: 'Desktop',
    },
    durationSeconds: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true }
)

analyticsEventSchema.index({ clientId: 1, date: 1 })

const AnalyticsEvent = mongoose.model('AnalyticsEvent', analyticsEventSchema)
export default AnalyticsEvent

