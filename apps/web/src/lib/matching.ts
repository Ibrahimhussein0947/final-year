import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { JobListItem } from '@/lib/jobs';
import type { PublicProfile } from '@/lib/applications';

export type ComponentKey = 'skills' | 'experience' | 'location' | 'qualification' | 'availability' | 'preferences' | 'criteria';
export type ScoredKey = ComponentKey | 'gpa' | 'own';
export interface OwnCriterion { id: string; label: string; points: number }

/** What an employer can give points to; sector requirements get points one by one. */
export const SCORING_KEYS = ['skills', 'experience', 'qualification', 'gpa', 'location', 'availability', 'preferences'] as const;
export type ScoringKey = (typeof SCORING_KEYS)[number];
export interface JobScoring { points: Record<ScoringKey, number>; requirements: Record<string, number>; custom?: OwnCriterion[] }
export const SCORING_LABEL: Record<ScoringKey, string> = {
  skills: 'Skills', experience: 'Years of experience', qualification: 'Education level', gpa: 'GPA',
  location: 'Location', availability: 'Availability', preferences: 'Pay and job type fit',
};
export type Eligibility = 'eligible' | 'not_eligible' | 'unknown' | 'n/a';
export type Strength = 'strong' | 'good' | 'partial' | 'weak';

export interface BriefMatch { score: number; confidence: number; strength: Strength; eligibility?: Eligibility }

export interface CriteriaDetail {
  met: { label: string; verified: boolean }[];
  unmet: { label: string; mustHave: boolean }[];
  unknown: { label: string; mustHave: boolean }[];
  eligibility: Eligibility;
}

export interface Match extends BriefMatch {
  explanation: string;
  components: Record<ComponentKey, { score: number | null; weight: number; note: string }> & { gpa?: { score: number | null; weight: number; note: string }; own?: { score: number | null; weight: number; note: string } };
  customScoring?: boolean;
  matchedSkills: string[];
  relatedSkills: { required: string; has: string; credit: number }[];
  missingSkills: string[];
  notAssessed: { component: ScoredKey; reason: string }[];
  distanceKm: number | null;
  engineVersion: string;
  criteria?: CriteriaDetail;
  eligibility?: Eligibility;
  /** Present when the AI service contributed; similarity is null when it did not. */
  semantic?: { similarity: number | null; score: number | null; lift: number };
}

export const COMPONENT_LABEL: Record<ScoredKey, string> = {
  gpa: 'GPA', own: "Employer's own criteria", skills: 'Skills', experience: 'Experience', location: 'Location',
  qualification: 'Qualification', availability: 'Availability', preferences: 'Pay and preferences', criteria: 'Sector requirements',
};

export interface RecommendedJob { job: JobListItem; match: Match }
export interface RecommendedWorker {
  workerId: string; name: string; headline: string | null; occupation: string | null; yearsExperience: number;
  photoUrl: string | null; location: string | null; skills: string[]; match: Match;
  invitation?: 'SENT' | 'APPLIED' | 'DECLINED' | null;
}

export const useRecommendedJobs = (limit = 10, enabled = true) =>
  useQuery({
    queryKey: ['recommended-jobs', limit],
    enabled,
    queryFn: () => api<{ reason: 'ok' | 'no_profile_data'; items: RecommendedJob[] }>(`/recommendations/jobs?limit=${limit}`),
  });

export const useMyMatch = (jobId: string | undefined, enabled: boolean) =>
  useQuery({ queryKey: ['my-match', jobId], enabled: enabled && !!jobId, queryFn: async () => (await api<{ match: Match }>(`/jobs/${jobId}/match`)).match });

export const useRecommendedWorkers = (jobId: string | undefined) =>
  useQuery({
    queryKey: ['recommended-workers', jobId],
    enabled: !!jobId,
    queryFn: () => api<{ job: { id: string; title: string }; items: RecommendedWorker[] }>(`/jobs/${jobId}/recommended-workers?limit=20`),
  });

export const useWorkerProfileForEmployer = (workerId: string | undefined) =>
  useQuery({ queryKey: ['worker-public', workerId], enabled: !!workerId, queryFn: async () => (await api<{ profile: PublicProfile }>(`/workers/${workerId}`)).profile });
