import { z } from 'zod';
import { GRADES, INCIDENT_DETECTORS, INCIDENT_DISPOSITIONS } from '../status.js';

// 12 11.6절: 자가 장애 요청

export const IncidentGradeRequestSchema = z.object({
  grade: z.enum(GRADES),
  expectedGrade: z.enum(GRADES),
});
export type IncidentGradeRequest = z.infer<typeof IncidentGradeRequestSchema>;

export const IncidentListQuerySchema = z.object({
  disposition: z.enum(INCIDENT_DISPOSITIONS).optional(),
  detector: z.enum(INCIDENT_DETECTORS).optional(),
  fingerprint: z.string().min(1).max(128).optional(),
  ticketId: z.string().min(1).max(64).optional(),
  from: z.coerce.number().int().min(0).optional(),
  to: z.coerce.number().int().min(0).optional(),
});
export type IncidentListQuery = z.infer<typeof IncidentListQuerySchema>;
