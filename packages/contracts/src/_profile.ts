/** 个人档案（跨专长助理共享、按敏感级别授权）的共享契约。 */
export type ProfileSensitivity = "basic" | "sensitive";

export interface ProfileSectionView {
  id: string;
  title: string;
  category: string;
  sensitivity: ProfileSensitivity;
  content: string;
  updatedAt: number;
  updatedBy?: string;
}

export interface ProfileProposalView {
  id: string;
  botId: string;
  botName?: string;
  title: string;
  category: string;
  sensitivity: ProfileSensitivity;
  content: string;
  reason?: string;
  status: "pending" | "accepted" | "declined";
  createdAt: number;
  decidedAt?: number;
}

export interface ProfileView {
  sections: ProfileSectionView[];
  proposals: ProfileProposalView[];
}
