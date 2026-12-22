
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "public": {
          Tables: {
            "accommodations": {
                  Row: {
                    "created_at": string,"created_by": string | null,"exam_id": string,"id": string,"note": string,"time_multiplier": number,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"exam_id": string,"id"?: string,"note"?: string,"time_multiplier"?: number,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"exam_id"?: string,"id"?: string,"note"?: string,"time_multiplier"?: number,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "accommodations_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "accommodations_exam_id_fkey"
      columns: ["exam_id"]
isOneToOne: false
      referencedRelation: "exams"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "accommodations_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"answer_artifacts": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"bytes": number,"capture_method": string,"created_at": string,"file_name": string,"id": string,"kind": string,"mime": string,"ord": number,"org_id": string,"removed_at": string | null,"scan_detail": string | null,"scan_status": string,"scanned_at": string | null,"sha256": string,"storage_key": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"bytes": number,"capture_method": string,"created_at"?: string,"file_name": string,"id"?: string,"kind": string,"mime": string,"ord"?: number,"org_id": string,"removed_at"?: string | null,"scan_detail"?: string | null,"scan_status"?: string,"scanned_at"?: string | null,"sha256": string,"storage_key": string,"user_id": string
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"bytes"?: number,"capture_method"?: string,"created_at"?: string,"file_name"?: string,"id"?: string,"kind"?: string,"mime"?: string,"ord"?: number,"org_id"?: string,"removed_at"?: string | null,"scan_detail"?: string | null,"scan_status"?: string,"scanned_at"?: string | null,"sha256"?: string,"storage_key"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "answer_artifacts_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "answer_artifacts_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: false
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "answer_artifacts_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "answer_artifacts_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"assignments": {
                  Row: {
                    "cohort_id": string | null,"created_at": string,"created_by": string | null,"id": string,"schedule_id": string,"user_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cohort_id"?: string | null,"created_at"?: string,"created_by"?: string | null,"id"?: string,"schedule_id": string,"user_id"?: string | null
                  }
                  Update: {
                    "cohort_id"?: string | null,"created_at"?: string,"created_by"?: string | null,"id"?: string,"schedule_id"?: string,"user_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "assignments_cohort_id_fkey"
      columns: ["cohort_id"]
isOneToOne: false
      referencedRelation: "cohorts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "assignments_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "assignments_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "assignments_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"attempt_identity": {
                  Row: {
                    "alternative_route": string | null,"attempt_id": string,"bypass_reason": string | null,"bypassed_at": string | null,"bypassed_by": string | null,"captured_at": string | null,"consent": string | null,"consent_at": string | null,"created_at": string,"face_asset_id": string | null,"id_card_asset_id": string | null,"org_id": string,"purge_reason": string | null,"purged_at": string | null,"schedule_id": string,"updated_at": string,"user_id": string,"verdict": string,"verified_at": string | null,"verified_by": string | null,"verify_note": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "alternative_route"?: string | null,"attempt_id": string,"bypass_reason"?: string | null,"bypassed_at"?: string | null,"bypassed_by"?: string | null,"captured_at"?: string | null,"consent"?: string | null,"consent_at"?: string | null,"created_at"?: string,"face_asset_id"?: string | null,"id_card_asset_id"?: string | null,"org_id": string,"purge_reason"?: string | null,"purged_at"?: string | null,"schedule_id": string,"updated_at"?: string,"user_id": string,"verdict"?: string,"verified_at"?: string | null,"verified_by"?: string | null,"verify_note"?: string | null
                  }
                  Update: {
                    "alternative_route"?: string | null,"attempt_id"?: string,"bypass_reason"?: string | null,"bypassed_at"?: string | null,"bypassed_by"?: string | null,"captured_at"?: string | null,"consent"?: string | null,"consent_at"?: string | null,"created_at"?: string,"face_asset_id"?: string | null,"id_card_asset_id"?: string | null,"org_id"?: string,"purge_reason"?: string | null,"purged_at"?: string | null,"schedule_id"?: string,"updated_at"?: string,"user_id"?: string,"verdict"?: string,"verified_at"?: string | null,"verified_by"?: string | null,"verify_note"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "attempt_identity_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: true
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_identity_face_asset_id_fkey"
      columns: ["face_asset_id"]
isOneToOne: false
      referencedRelation: "media_assets"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_identity_id_card_asset_id_fkey"
      columns: ["id_card_asset_id"]
isOneToOne: false
      referencedRelation: "media_assets"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_identity_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_identity_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_identity_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"attempt_items": {
                  Row: {
                    "attempt_id": string,"created_at": string,"id": string,"max_marks": number,"option_order": (number)[],"position": number,"question_version_id": string,"rule_id": string | null,"section_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"created_at"?: string,"id"?: string,"max_marks": number,"option_order"?: (number)[],"position": number,"question_version_id": string,"rule_id"?: string | null,"section_id"?: string | null
                  }
                  Update: {
                    "attempt_id"?: string,"created_at"?: string,"id"?: string,"max_marks"?: number,"option_order"?: (number)[],"position"?: number,"question_version_id"?: string,"rule_id"?: string | null,"section_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "attempt_items_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_items_question_version_id_fkey"
      columns: ["question_version_id"]
isOneToOne: false
      referencedRelation: "question_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_items_section_id_fkey"
      columns: ["section_id"]
isOneToOne: false
      referencedRelation: "sections"
      referencedColumns: ["id"]
    }
                  ]
                },"attempt_sections": {
                  Row: {
                    "attempt_id": string,"created_at": string,"deadline_at": string | null,"duration_sec": number | null,"entered_count": number,"id": string,"lock_reason": string | null,"locked_at": string | null,"ord": number,"section_id": string | null,"started_at": string | null,"title": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"created_at"?: string,"deadline_at"?: string | null,"duration_sec"?: number | null,"entered_count"?: number,"id"?: string,"lock_reason"?: string | null,"locked_at"?: string | null,"ord": number,"section_id"?: string | null,"started_at"?: string | null,"title"?: string,"updated_at"?: string
                  }
                  Update: {
                    "attempt_id"?: string,"created_at"?: string,"deadline_at"?: string | null,"duration_sec"?: number | null,"entered_count"?: number,"id"?: string,"lock_reason"?: string | null,"locked_at"?: string | null,"ord"?: number,"section_id"?: string | null,"started_at"?: string | null,"title"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "attempt_sections_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempt_sections_section_id_fkey"
      columns: ["section_id"]
isOneToOne: false
      referencedRelation: "sections"
      referencedColumns: ["id"]
    }
                  ]
                },"attempts": {
                  Row: {
                    "active_session_id": string | null,"created_at": string,"deadline_at": string | null,"duration_sec": number,"exam_version_id": string,"grace_sec": number,"id": string,"last_seen_at": string | null,"org_id": string,"paper_jsonb": Json | null,"paused_at": string | null,"paused_total_sec": number,"reopened_count": number,"schedule_id": string,"seed": number,"session_claimed_at": string | null,"started_at": string | null,"status": string,"submit_reason": string | null,"submitted_at": string | null,"time_multiplier": number,"total_items": number,"total_marks": number,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "active_session_id"?: string | null,"created_at"?: string,"deadline_at"?: string | null,"duration_sec": number,"exam_version_id": string,"grace_sec"?: number,"id"?: string,"last_seen_at"?: string | null,"org_id": string,"paper_jsonb"?: Json | null,"paused_at"?: string | null,"paused_total_sec"?: number,"reopened_count"?: number,"schedule_id": string,"seed": number,"session_claimed_at"?: string | null,"started_at"?: string | null,"status"?: string,"submit_reason"?: string | null,"submitted_at"?: string | null,"time_multiplier"?: number,"total_items"?: number,"total_marks"?: number,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "active_session_id"?: string | null,"created_at"?: string,"deadline_at"?: string | null,"duration_sec"?: number,"exam_version_id"?: string,"grace_sec"?: number,"id"?: string,"last_seen_at"?: string | null,"org_id"?: string,"paper_jsonb"?: Json | null,"paused_at"?: string | null,"paused_total_sec"?: number,"reopened_count"?: number,"schedule_id"?: string,"seed"?: number,"session_claimed_at"?: string | null,"started_at"?: string | null,"status"?: string,"submit_reason"?: string | null,"submitted_at"?: string | null,"time_multiplier"?: number,"total_items"?: number,"total_marks"?: number,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "attempts_exam_version_id_fkey"
      columns: ["exam_version_id"]
isOneToOne: false
      referencedRelation: "exam_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempts_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempts_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "attempts_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"audit_log": {
                  Row: {
                    "action": string,"actor_id": string | null,"after_jsonb": Json | null,"before_jsonb": Json | null,"entity": string,"entity_id": string | null,"id": number,"ip": unknown,"org_id": string | null,"ts": string,"user_agent": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"actor_id"?: string | null,"after_jsonb"?: Json | null,"before_jsonb"?: Json | null,"entity": string,"entity_id"?: string | null,"id"?: never,"ip"?: unknown,"org_id"?: string | null,"ts"?: string,"user_agent"?: string | null
                  }
                  Update: {
                    "action"?: string,"actor_id"?: string | null,"after_jsonb"?: Json | null,"before_jsonb"?: Json | null,"entity"?: string,"entity_id"?: string | null,"id"?: never,"ip"?: unknown,"org_id"?: string | null,"ts"?: string,"user_agent"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"capture_tokens": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"created_at": string,"expires_at": string,"id": string,"last_used_at": string | null,"max_uses": number,"org_id": string,"revoked_at": string | null,"token_hash": string,"used_count": number,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"created_at"?: string,"expires_at": string,"id"?: string,"last_used_at"?: string | null,"max_uses"?: number,"org_id": string,"revoked_at"?: string | null,"token_hash": string,"used_count"?: number,"user_id": string
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"created_at"?: string,"expires_at"?: string,"id"?: string,"last_used_at"?: string | null,"max_uses"?: number,"org_id"?: string,"revoked_at"?: string | null,"token_hash"?: string,"used_count"?: number,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "capture_tokens_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "capture_tokens_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: false
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "capture_tokens_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "capture_tokens_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"code_submissions": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"completed_at": string | null,"created_at": string,"error": string | null,"id": string,"kind": string,"language_key": string,"limits_jsonb": NonNullable<Json>,"source": string,"source_sha256": string,"status": string,"tests_passed": number,"tests_total": number
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"completed_at"?: string | null,"created_at"?: string,"error"?: string | null,"id"?: string,"kind": string,"language_key": string,"limits_jsonb"?: NonNullable<Json>,"source"?: string,"source_sha256": string,"status"?: string,"tests_passed"?: number,"tests_total"?: number
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"completed_at"?: string | null,"created_at"?: string,"error"?: string | null,"id"?: string,"kind"?: string,"language_key"?: string,"limits_jsonb"?: NonNullable<Json>,"source"?: string,"source_sha256"?: string,"status"?: string,"tests_passed"?: number,"tests_total"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "code_submissions_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "code_submissions_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: false
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    }
                  ]
                },"code_test_results": {
                  Row: {
                    "compile_output": string | null,"created_at": string,"hidden": boolean,"id": number,"memory_kb": number | null,"passed": boolean,"status": string,"stderr_excerpt": string | null,"stdout_excerpt": string | null,"submission_id": string,"test_id": string,"time_ms": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "compile_output"?: string | null,"created_at"?: string,"hidden": boolean,"id"?: never,"memory_kb"?: number | null,"passed": boolean,"status": string,"stderr_excerpt"?: string | null,"stdout_excerpt"?: string | null,"submission_id": string,"test_id": string,"time_ms"?: number | null
                  }
                  Update: {
                    "compile_output"?: string | null,"created_at"?: string,"hidden"?: boolean,"id"?: never,"memory_kb"?: number | null,"passed"?: boolean,"status"?: string,"stderr_excerpt"?: string | null,"stdout_excerpt"?: string | null,"submission_id"?: string,"test_id"?: string,"time_ms"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "code_test_results_submission_id_fkey"
      columns: ["submission_id"]
isOneToOne: false
      referencedRelation: "code_submissions"
      referencedColumns: ["id"]
    }
                  ]
                },"cohort_members": {
                  Row: {
                    "added_by": string | null,"cohort_id": string,"created_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "added_by"?: string | null,"cohort_id": string,"created_at"?: string,"user_id": string
                  }
                  Update: {
                    "added_by"?: string | null,"cohort_id"?: string,"created_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "cohort_members_added_by_fkey"
      columns: ["added_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "cohort_members_cohort_id_fkey"
      columns: ["cohort_id"]
isOneToOne: false
      referencedRelation: "cohorts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "cohort_members_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"cohorts": {
                  Row: {
                    "created_at": string,"created_by": string | null,"id": string,"name": string,"org_id": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"id"?: string,"name": string,"org_id": string,"status"?: string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"id"?: string,"name"?: string,"org_id"?: string,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "cohorts_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "cohorts_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    }
                  ]
                },"exam_seb_configs": {
                  Row: {
                    "browser_exam_keys": (string)[],"config_key": string | null,"config_xml": string | null,"created_at": string,"created_by": string | null,"exam_version_id": string,"quit_password_hash": string | null,"start_url": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "browser_exam_keys"?: (string)[],"config_key"?: string | null,"config_xml"?: string | null,"created_at"?: string,"created_by"?: string | null,"exam_version_id": string,"quit_password_hash"?: string | null,"start_url"?: string,"updated_at"?: string
                  }
                  Update: {
                    "browser_exam_keys"?: (string)[],"config_key"?: string | null,"config_xml"?: string | null,"created_at"?: string,"created_by"?: string | null,"exam_version_id"?: string,"quit_password_hash"?: string | null,"start_url"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "exam_seb_configs_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "exam_seb_configs_exam_version_id_fkey"
      columns: ["exam_version_id"]
isOneToOne: true
      referencedRelation: "exam_versions"
      referencedColumns: ["id"]
    }
                  ]
                },"exam_versions": {
                  Row: {
                    "created_at": string,"created_by": string | null,"exam_id": string,"id": string,"published_at": string | null,"published_by": string | null,"settings_jsonb": NonNullable<Json>,"summary_jsonb": Json | null,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"exam_id": string,"id"?: string,"published_at"?: string | null,"published_by"?: string | null,"settings_jsonb"?: NonNullable<Json>,"summary_jsonb"?: Json | null,"version": number
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"exam_id"?: string,"id"?: string,"published_at"?: string | null,"published_by"?: string | null,"settings_jsonb"?: NonNullable<Json>,"summary_jsonb"?: Json | null,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "exam_versions_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "exam_versions_exam_id_fkey"
      columns: ["exam_id"]
isOneToOne: false
      referencedRelation: "exams"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "exam_versions_published_by_fkey"
      columns: ["published_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"exams": {
                  Row: {
                    "created_at": string,"created_by": string | null,"description": string,"id": string,"mode_key": string,"org_id": string,"owner_id": string,"status": string,"title": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_by"?: string | null,"description"?: string,"id"?: string,"mode_key"?: string,"org_id": string,"owner_id": string,"status"?: string,"title": string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"created_by"?: string | null,"description"?: string,"id"?: string,"mode_key"?: string,"org_id"?: string,"owner_id"?: string,"status"?: string,"title"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "exams_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "exams_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "exams_owner_id_fkey"
      columns: ["owner_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"grader_marks": {
                  Row: {
                    "attempt_item_id": string,"created_at": string,"criteria_jsonb": Json | null,"feedback": string | null,"grader_id": string,"id": string,"is_reconciliation": boolean,"org_id": string,"score": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_item_id": string,"created_at"?: string,"criteria_jsonb"?: Json | null,"feedback"?: string | null,"grader_id": string,"id"?: string,"is_reconciliation"?: boolean,"org_id": string,"score": number,"updated_at"?: string
                  }
                  Update: {
                    "attempt_item_id"?: string,"created_at"?: string,"criteria_jsonb"?: Json | null,"feedback"?: string | null,"grader_id"?: string,"id"?: string,"is_reconciliation"?: boolean,"org_id"?: string,"score"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "grader_marks_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: false
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grader_marks_grader_id_fkey"
      columns: ["grader_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grader_marks_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    }
                  ]
                },"grades": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"auto": boolean,"graded_at": string,"grader_id": string | null,"max_marks": number,"rubric_jsonb": Json | null,"score": number
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"auto"?: boolean,"graded_at"?: string,"grader_id"?: string | null,"max_marks": number,"rubric_jsonb"?: Json | null,"score": number
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"auto"?: boolean,"graded_at"?: string,"grader_id"?: string | null,"max_marks"?: number,"rubric_jsonb"?: Json | null,"score"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "grades_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grades_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: true
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grades_grader_id_fkey"
      columns: ["grader_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"grading_tasks": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"claimed_at": string | null,"claimed_by": string | null,"created_at": string,"exam_version_id": string,"marks_recorded": number,"max_marks": number,"org_id": string,"position": number,"question_version_id": string,"required_marks": number,"resolved_at": string | null,"resolved_score": number | null,"schedule_id": string,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"claimed_at"?: string | null,"claimed_by"?: string | null,"created_at"?: string,"exam_version_id": string,"marks_recorded"?: number,"max_marks": number,"org_id": string,"position": number,"question_version_id": string,"required_marks"?: number,"resolved_at"?: string | null,"resolved_score"?: number | null,"schedule_id": string,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"claimed_at"?: string | null,"claimed_by"?: string | null,"created_at"?: string,"exam_version_id"?: string,"marks_recorded"?: number,"max_marks"?: number,"org_id"?: string,"position"?: number,"question_version_id"?: string,"required_marks"?: number,"resolved_at"?: string | null,"resolved_score"?: number | null,"schedule_id"?: string,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "grading_tasks_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grading_tasks_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: true
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grading_tasks_claimed_by_fkey"
      columns: ["claimed_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grading_tasks_exam_version_id_fkey"
      columns: ["exam_version_id"]
isOneToOne: false
      referencedRelation: "exam_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grading_tasks_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grading_tasks_question_version_id_fkey"
      columns: ["question_version_id"]
isOneToOne: false
      referencedRelation: "question_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "grading_tasks_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    }
                  ]
                },"import_draft_files": {
                  Row: {
                    "created_at": string,"data": string,"draft_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"data": string,"draft_id": string
                  }
                  Update: {
                    "created_at"?: string,"data"?: string,"draft_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "import_draft_files_draft_id_fkey"
      columns: ["draft_id"]
isOneToOne: true
      referencedRelation: "import_drafts"
      referencedColumns: ["id"]
    }
                  ]
                },"import_drafts": {
                  Row: {
                    "audit_event_id": number | null,"bank_id": string,"committed_at": string | null,"committed_questions": number | null,"created_at": string,"error": string | null,"fingerprint": string,"flagged_rows": number,"id": string,"notes_jsonb": NonNullable<Json>,"org_id": string,"rows_jsonb": NonNullable<Json>,"source_bytes": number,"source_filename": string,"source_kind": string,"status": string,"total_rows": number,"updated_at": string,"uploader_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "audit_event_id"?: number | null,"bank_id": string,"committed_at"?: string | null,"committed_questions"?: number | null,"created_at"?: string,"error"?: string | null,"fingerprint": string,"flagged_rows"?: number,"id"?: string,"notes_jsonb"?: NonNullable<Json>,"org_id": string,"rows_jsonb"?: NonNullable<Json>,"source_bytes": number,"source_filename": string,"source_kind": string,"status"?: string,"total_rows"?: number,"updated_at"?: string,"uploader_id": string
                  }
                  Update: {
                    "audit_event_id"?: number | null,"bank_id"?: string,"committed_at"?: string | null,"committed_questions"?: number | null,"created_at"?: string,"error"?: string | null,"fingerprint"?: string,"flagged_rows"?: number,"id"?: string,"notes_jsonb"?: NonNullable<Json>,"org_id"?: string,"rows_jsonb"?: NonNullable<Json>,"source_bytes"?: number,"source_filename"?: string,"source_kind"?: string,"status"?: string,"total_rows"?: number,"updated_at"?: string,"uploader_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "import_drafts_bank_id_fkey"
      columns: ["bank_id"]
isOneToOne: false
      referencedRelation: "question_banks"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "import_drafts_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "import_drafts_uploader_id_fkey"
      columns: ["uploader_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"integrity_events": {
                  Row: {
                    "attempt_id": string,"client_ts": string | null,"counted": boolean,"detail_jsonb": NonNullable<Json>,"id": number,"ip": unknown,"org_id": string,"schedule_id": string,"server_ts": string,"session_id": string | null,"type": string,"user_agent": string | null,"user_id": string,"warning_number": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"client_ts"?: string | null,"counted"?: boolean,"detail_jsonb"?: NonNullable<Json>,"id"?: never,"ip"?: unknown,"org_id": string,"schedule_id": string,"server_ts"?: string,"session_id"?: string | null,"type": string,"user_agent"?: string | null,"user_id": string,"warning_number"?: number | null
                  }
                  Update: {
                    "attempt_id"?: string,"client_ts"?: string | null,"counted"?: boolean,"detail_jsonb"?: NonNullable<Json>,"id"?: never,"ip"?: unknown,"org_id"?: string,"schedule_id"?: string,"server_ts"?: string,"session_id"?: string | null,"type"?: string,"user_agent"?: string | null,"user_id"?: string,"warning_number"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "integrity_events_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "integrity_events_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "integrity_events_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "integrity_events_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"invigilator_actions": {
                  Row: {
                    "action": string,"actor_id": string | null,"attempt_id": string | null,"detail_jsonb": NonNullable<Json>,"id": number,"org_id": string,"reason": string,"schedule_id": string | null,"subject_user_id": string | null,"ts": string
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"actor_id"?: string | null,"attempt_id"?: string | null,"detail_jsonb"?: NonNullable<Json>,"id"?: never,"org_id": string,"reason"?: string,"schedule_id"?: string | null,"subject_user_id"?: string | null,"ts"?: string
                  }
                  Update: {
                    "action"?: string,"actor_id"?: string | null,"attempt_id"?: string | null,"detail_jsonb"?: NonNullable<Json>,"id"?: never,"org_id"?: string,"reason"?: string,"schedule_id"?: string | null,"subject_user_id"?: string | null,"ts"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "invigilator_actions_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invigilator_actions_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invigilator_actions_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    }
                  ]
                },"login_attempts": {
                  Row: {
                    "account_key": string,"failures": number,"first_failure_at": string,"ip_key": string,"last_failure_at": string,"locked_until": string | null,"unlocked_at": string | null,"unlocked_by": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "account_key": string,"failures"?: number,"first_failure_at"?: string,"ip_key": string,"last_failure_at"?: string,"locked_until"?: string | null,"unlocked_at"?: string | null,"unlocked_by"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "account_key"?: string,"failures"?: number,"first_failure_at"?: string,"ip_key"?: string,"last_failure_at"?: string,"locked_until"?: string | null,"unlocked_at"?: string | null,"unlocked_by"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"media_assets": {
                  Row: {
                    "alt_text": string,"attempt_id": string | null,"bucket": string,"bytes": number | null,"client_ts": string | null,"created_at": string,"created_by": string | null,"id": string,"kind": string,"mime": string,"org_id": string,"sha256": string,"storage_key": string
                  }
                  ComputedFields: never
                  Insert: {
                    "alt_text": string,"attempt_id"?: string | null,"bucket"?: string,"bytes"?: number | null,"client_ts"?: string | null,"created_at"?: string,"created_by"?: string | null,"id"?: string,"kind"?: string,"mime": string,"org_id": string,"sha256": string,"storage_key": string
                  }
                  Update: {
                    "alt_text"?: string,"attempt_id"?: string | null,"bucket"?: string,"bytes"?: number | null,"client_ts"?: string | null,"created_at"?: string,"created_by"?: string | null,"id"?: string,"kind"?: string,"mime"?: string,"org_id"?: string,"sha256"?: string,"storage_key"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "media_assets_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_assets_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "media_assets_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    }
                  ]
                },"orgs": {
                  Row: {
                    "created_at": string,"id": string,"name": string,"slug": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"name": string,"slug": string,"status"?: string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"name"?: string,"slug"?: string,"status"?: string
                  }
                  Relationships: [
                    
                  ]
                },"profiles": {
                  Row: {
                    "created_at": string,"full_name": string,"id": string,"org_id": string | null,"phone": string,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"full_name"?: string,"id": string,"org_id"?: string | null,"phone"?: string,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"full_name"?: string,"id"?: string,"org_id"?: string | null,"phone"?: string,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "profiles_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    }
                  ]
                },"question_banks": {
                  Row: {
                    "created_at": string,"description": string,"id": string,"name": string,"org_id": string,"owner_id": string,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"description"?: string,"id"?: string,"name": string,"org_id": string,"owner_id": string,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "created_at"?: string,"description"?: string,"id"?: string,"name"?: string,"org_id"?: string,"owner_id"?: string,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "question_banks_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "question_banks_owner_id_fkey"
      columns: ["owner_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"question_versions": {
                  Row: {
                    "answer_key_jsonb": NonNullable<Json>,"created_at": string,"created_by": string | null,"default_marks": number,"id": string,"negative_marks": number,"payload_jsonb": NonNullable<Json>,"question_id": string,"rubric_jsonb": Json | null,"stem_rich": string,"type": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "answer_key_jsonb": NonNullable<Json>,"created_at"?: string,"created_by"?: string | null,"default_marks": number,"id"?: string,"negative_marks"?: number,"payload_jsonb"?: NonNullable<Json>,"question_id": string,"rubric_jsonb"?: Json | null,"stem_rich": string,"type": string,"version": number
                  }
                  Update: {
                    "answer_key_jsonb"?: NonNullable<Json>,"created_at"?: string,"created_by"?: string | null,"default_marks"?: number,"id"?: string,"negative_marks"?: number,"payload_jsonb"?: NonNullable<Json>,"question_id"?: string,"rubric_jsonb"?: Json | null,"stem_rich"?: string,"type"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "question_versions_question_id_fkey"
      columns: ["question_id"]
isOneToOne: false
      referencedRelation: "questions"
      referencedColumns: ["id"]
    }
                  ]
                },"questions": {
                  Row: {
                    "bank_id": string,"created_at": string,"created_by": string | null,"current_version_id": string | null,"difficulty": number | null,"external_ref": string | null,"id": string,"status": string,"tags": (string)[],"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "bank_id": string,"created_at"?: string,"created_by"?: string | null,"current_version_id"?: string | null,"difficulty"?: number | null,"external_ref"?: string | null,"id"?: string,"status"?: string,"tags"?: (string)[],"updated_at"?: string
                  }
                  Update: {
                    "bank_id"?: string,"created_at"?: string,"created_by"?: string | null,"current_version_id"?: string | null,"difficulty"?: number | null,"external_ref"?: string | null,"id"?: string,"status"?: string,"tags"?: (string)[],"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "questions_bank_id_fkey"
      columns: ["bank_id"]
isOneToOne: false
      referencedRelation: "question_banks"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "questions_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "questions_current_version_fk"
      columns: ["current_version_id"]
isOneToOne: false
      referencedRelation: "question_versions"
      referencedColumns: ["id"]
    }
                  ]
                },"response_events": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"client_ts": string | null,"id": number,"idempotency_key": string,"seq": number,"server_ts": string,"value_jsonb": Json | null
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"client_ts"?: string | null,"id"?: never,"idempotency_key": string,"seq": number,"server_ts"?: string,"value_jsonb"?: Json | null
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"client_ts"?: string | null,"id"?: never,"idempotency_key"?: string,"seq"?: number,"server_ts"?: string,"value_jsonb"?: Json | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "response_events_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "response_events_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: false
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    }
                  ]
                },"responses": {
                  Row: {
                    "attempt_id": string,"attempt_item_id": string,"flagged": boolean,"seq": number,"updated_at": string,"value_jsonb": Json | null,"visited": boolean
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempt_item_id": string,"flagged"?: boolean,"seq"?: number,"updated_at"?: string,"value_jsonb"?: Json | null,"visited"?: boolean
                  }
                  Update: {
                    "attempt_id"?: string,"attempt_item_id"?: string,"flagged"?: boolean,"seq"?: number,"updated_at"?: string,"value_jsonb"?: Json | null,"visited"?: boolean
                  }
                  Relationships: [
                    {
      foreignKeyName: "responses_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "responses_attempt_item_id_fkey"
      columns: ["attempt_item_id"]
isOneToOne: true
      referencedRelation: "attempt_items"
      referencedColumns: ["id"]
    }
                  ]
                },"result_deliveries": {
                  Row: {
                    "attempt_id": string,"attempts": number,"channel": string,"claimed_at": string,"last_error": string | null,"provider": string | null,"provider_message_id": string | null,"recipient": string,"sent_at": string | null,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id": string,"attempts"?: number,"channel"?: string,"claimed_at"?: string,"last_error"?: string | null,"provider"?: string | null,"provider_message_id"?: string | null,"recipient": string,"sent_at"?: string | null,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "attempt_id"?: string,"attempts"?: number,"channel"?: string,"claimed_at"?: string,"last_error"?: string | null,"provider"?: string | null,"provider_message_id"?: string | null,"recipient"?: string,"sent_at"?: string | null,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "result_deliveries_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: false
      referencedRelation: "results"
      referencedColumns: ["attempt_id"]
    }
                  ]
                },"results": {
                  Row: {
                    "answered": number,"attempt_id": string,"correct": number,"engine_version": string | null,"exam_version_id": string,"graded_at": string,"item_count": number,"max_total": number,"org_id": string,"release_policy": string,"released_at": string | null,"released_by": string | null,"schedule_id": string,"section_scores_jsonb": NonNullable<Json>,"total": number,"unanswered": number,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "answered"?: number,"attempt_id": string,"correct"?: number,"engine_version"?: string | null,"exam_version_id": string,"graded_at"?: string,"item_count"?: number,"max_total": number,"org_id": string,"release_policy"?: string,"released_at"?: string | null,"released_by"?: string | null,"schedule_id": string,"section_scores_jsonb"?: NonNullable<Json>,"total": number,"unanswered"?: number,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "answered"?: number,"attempt_id"?: string,"correct"?: number,"engine_version"?: string | null,"exam_version_id"?: string,"graded_at"?: string,"item_count"?: number,"max_total"?: number,"org_id"?: string,"release_policy"?: string,"released_at"?: string | null,"released_by"?: string | null,"schedule_id"?: string,"section_scores_jsonb"?: NonNullable<Json>,"total"?: number,"unanswered"?: number,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "results_attempt_id_fkey"
      columns: ["attempt_id"]
isOneToOne: true
      referencedRelation: "attempts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "results_exam_version_id_fkey"
      columns: ["exam_version_id"]
isOneToOne: false
      referencedRelation: "exam_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "results_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "results_released_by_fkey"
      columns: ["released_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "results_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "results_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"roles": {
                  Row: {
                    "is_staff": boolean,"key": string,"label": string,"sort_order": number
                  }
                  ComputedFields: never
                  Insert: {
                    "is_staff"?: boolean,"key": string,"label": string,"sort_order"?: number
                  }
                  Update: {
                    "is_staff"?: boolean,"key"?: string,"label"?: string,"sort_order"?: number
                  }
                  Relationships: [
                    
                  ]
                },"schedule_analytics": {
                  Row: {
                    "computed_at": string | null,"error": string | null,"kind": string,"org_id": string,"payload_jsonb": Json | null,"requested_at": string,"sample_size": number,"schedule_id": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "computed_at"?: string | null,"error"?: string | null,"kind": string,"org_id": string,"payload_jsonb"?: Json | null,"requested_at"?: string,"sample_size"?: number,"schedule_id": string,"status"?: string
                  }
                  Update: {
                    "computed_at"?: string | null,"error"?: string | null,"kind"?: string,"org_id"?: string,"payload_jsonb"?: Json | null,"requested_at"?: string,"sample_size"?: number,"schedule_id"?: string,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "schedule_analytics_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "schedule_analytics_schedule_id_fkey"
      columns: ["schedule_id"]
isOneToOne: false
      referencedRelation: "schedules"
      referencedColumns: ["id"]
    }
                  ]
                },"schedules": {
                  Row: {
                    "centre_id": string | null,"closes_at": string,"created_at": string,"created_by": string | null,"exam_version_id": string,"id": string,"late_start_limit_sec": number,"name": string,"opens_at": string,"org_id": string,"status": string,"timezone": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "centre_id"?: string | null,"closes_at": string,"created_at"?: string,"created_by"?: string | null,"exam_version_id": string,"id"?: string,"late_start_limit_sec"?: number,"name"?: string,"opens_at": string,"org_id": string,"status"?: string,"timezone"?: string,"updated_at"?: string
                  }
                  Update: {
                    "centre_id"?: string | null,"closes_at"?: string,"created_at"?: string,"created_by"?: string | null,"exam_version_id"?: string,"id"?: string,"late_start_limit_sec"?: number,"name"?: string,"opens_at"?: string,"org_id"?: string,"status"?: string,"timezone"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "schedules_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "schedules_exam_version_id_fkey"
      columns: ["exam_version_id"]
isOneToOne: false
      referencedRelation: "exam_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "schedules_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    }
                  ]
                },"section_rules": {
                  Row: {
                    "created_at": string,"draw_count": number | null,"id": string,"kind": string,"marks_override": number | null,"ord": number,"pool_filter_jsonb": Json | null,"question_version_id": string | null,"section_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"draw_count"?: number | null,"id"?: string,"kind": string,"marks_override"?: number | null,"ord"?: number,"pool_filter_jsonb"?: Json | null,"question_version_id"?: string | null,"section_id": string
                  }
                  Update: {
                    "created_at"?: string,"draw_count"?: number | null,"id"?: string,"kind"?: string,"marks_override"?: number | null,"ord"?: number,"pool_filter_jsonb"?: Json | null,"question_version_id"?: string | null,"section_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "section_rules_question_version_id_fkey"
      columns: ["question_version_id"]
isOneToOne: false
      referencedRelation: "question_versions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "section_rules_section_id_fkey"
      columns: ["section_id"]
isOneToOne: false
      referencedRelation: "sections"
      referencedColumns: ["id"]
    }
                  ]
                },"sections": {
                  Row: {
                    "created_at": string,"duration_sec": number | null,"exam_version_id": string,"id": string,"ord": number,"scoring_policy_jsonb": NonNullable<Json>,"title": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"duration_sec"?: number | null,"exam_version_id": string,"id"?: string,"ord": number,"scoring_policy_jsonb"?: NonNullable<Json>,"title": string
                  }
                  Update: {
                    "created_at"?: string,"duration_sec"?: number | null,"exam_version_id"?: string,"id"?: string,"ord"?: number,"scoring_policy_jsonb"?: NonNullable<Json>,"title"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "sections_exam_version_id_fkey"
      columns: ["exam_version_id"]
isOneToOne: false
      referencedRelation: "exam_versions"
      referencedColumns: ["id"]
    }
                  ]
                },"sso_identities": {
                  Row: {
                    "claims_jsonb": NonNullable<Json>,"email": string | null,"id": string,"last_login_at": string | null,"linked_at": string,"login_count": number,"org_id": string | null,"provider": string,"subject": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "claims_jsonb"?: NonNullable<Json>,"email"?: string | null,"id"?: string,"last_login_at"?: string | null,"linked_at"?: string,"login_count"?: number,"org_id"?: string | null,"provider": string,"subject": string,"user_id": string
                  }
                  Update: {
                    "claims_jsonb"?: NonNullable<Json>,"email"?: string | null,"id"?: string,"last_login_at"?: string | null,"linked_at"?: string,"login_count"?: number,"org_id"?: string | null,"provider"?: string,"subject"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "sso_identities_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "sso_identities_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"sso_role_mappings": {
                  Row: {
                    "claim": string,"claim_value": string,"created_at": string,"created_by": string | null,"id": string,"org_id": string,"provider": string,"role_key": string,"scope_id": string | null,"scope_type": string
                  }
                  ComputedFields: never
                  Insert: {
                    "claim"?: string,"claim_value": string,"created_at"?: string,"created_by"?: string | null,"id"?: string,"org_id": string,"provider": string,"role_key": string,"scope_id"?: string | null,"scope_type"?: string
                  }
                  Update: {
                    "claim"?: string,"claim_value"?: string,"created_at"?: string,"created_by"?: string | null,"id"?: string,"org_id"?: string,"provider"?: string,"role_key"?: string,"scope_id"?: string | null,"scope_type"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "sso_role_mappings_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "sso_role_mappings_org_id_fkey"
      columns: ["org_id"]
isOneToOne: false
      referencedRelation: "orgs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "sso_role_mappings_role_key_fkey"
      columns: ["role_key"]
isOneToOne: false
      referencedRelation: "roles"
      referencedColumns: ["key"]
    }
                  ]
                },"storage_purge_queue": {
                  Row: {
                    "attempt_id": string | null,"attempts": number,"bucket": string,"claimed_at": string | null,"id": number,"kind": string,"last_error": string | null,"purged_at": string | null,"queued_at": string,"reason": string,"storage_key": string
                  }
                  ComputedFields: never
                  Insert: {
                    "attempt_id"?: string | null,"attempts"?: number,"bucket": string,"claimed_at"?: string | null,"id"?: never,"kind": string,"last_error"?: string | null,"purged_at"?: string | null,"queued_at"?: string,"reason"?: string,"storage_key": string
                  }
                  Update: {
                    "attempt_id"?: string | null,"attempts"?: number,"bucket"?: string,"claimed_at"?: string | null,"id"?: never,"kind"?: string,"last_error"?: string | null,"purged_at"?: string | null,"queued_at"?: string,"reason"?: string,"storage_key"?: string
                  }
                  Relationships: [
                    
                  ]
                },"user_roles": {
                  Row: {
                    "created_at": string,"granted_by": string | null,"id": string,"role_key": string,"scope_id": string | null,"scope_type": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"granted_by"?: string | null,"id"?: string,"role_key": string,"scope_id"?: string | null,"scope_type": string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"granted_by"?: string | null,"id"?: string,"role_key"?: string,"scope_id"?: string | null,"scope_type"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_roles_granted_by_fkey"
      columns: ["granted_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "user_roles_role_key_fkey"
      columns: ["role_key"]
isOneToOne: false
      referencedRelation: "roles"
      referencedColumns: ["key"]
    },{
      foreignKeyName: "user_roles_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                }
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "apply_attempt_grade":
{ Args: { "p_attempt_id": string,"p_items": Json,"p_pending"?: Json,"p_release"?: boolean,"p_release_policy"?: string,"p_required_marks"?: number,"p_result": Json }; Returns: Json
                           },
"artifact_storage_key":
{ Args: { "p_artifact_id": string }; Returns: {
              "file_name": string,"mime": string,"scan_status": string,"storage_key": string
            }[]
                           },
"attach_answer_artifact":
{ Args: { "p_attempt_item_id": string,"p_bytes": number,"p_capture_method"?: string,"p_file_name": string,"p_mime": string,"p_on_behalf_of"?: string,"p_sha256": string,"p_storage_key": string }; Returns: Json
                           },
"attach_identity_capture":
{ Args: { "p_alt_text": string,"p_attempt_id": string,"p_bytes": number,"p_kind": string,"p_mime": string,"p_sha256": string,"p_storage_key": string }; Returns: Json
                           },
"attempt_heartbeat":
{ Args: { "p_attempt_id": string,"p_session_id"?: string }; Returns: Json
                           },
"attempt_media_asset":
{ Args: { "p_asset_id": string,"p_attempt_id": string }; Returns: {
              "alt_text": string,"mime": string,"storage_key": string
            }[]
                           },
"attempt_seb_requirement":
{ Args: { "p_attempt_id": string }; Returns: Json
                           },
"attempts_ready_for_result":
{ Args: { "p_limit"?: number }; Returns: {
              "attempt_id": string,"schedule_id": string
            }[]
                           },
"bypass_identity_check":
{ Args: { "p_attempt_id": string,"p_reason": string }; Returns: Json
                           },
"cancel_import_draft":
{ Args: { "p_draft_id": string }; Returns: Json
                           },
"candidate_emails_in_use":
{ Args: { "p_emails": (string)[] }; Returns: {
              "email": string
            }[]
                           },
"candidate_provisioning_scope":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"capture_storage_key":
{ Args: { "p_capture_id": string }; Returns: Json
                           },
"claim_exam_session":
{ Args: { "p_attempt_id": string,"p_session_id": string }; Returns: Json
                           },
"claim_import_draft":
{ Args: { "p_draft_id": string }; Returns: Json
                           },
"claim_result_email":
{ Args: { "p_attempt_id": string,"p_recipient": string }; Returns: boolean
                           },
"claim_storage_purge":
{ Args: { "p_limit"?: number }; Returns: {
              "bucket": string,"id": number,"kind": string,"storage_key": string
            }[]
                           },
"commit_import_draft":
{ Args: { "p_draft_id": string,"p_rows": Json }; Returns: Json
                           },
"complete_code_submission":
{ Args: { "p_error"?: string,"p_results"?: Json,"p_status": string,"p_submission_id": string }; Returns: Json
                           },
"complete_import_draft":
{ Args: { "p_draft_id": string,"p_error"?: string,"p_notes"?: Json,"p_rows"?: Json,"p_status": string }; Returns: Json
                           },
"complete_storage_purge":
{ Args: { "p_error"?: string,"p_ids": (number)[] }; Returns: Json
                           },
"consume_capture_token":
{ Args: { "p_token_hash": string }; Returns: Json
                           },
"create_import_draft":
{ Args: { "p_bank_id": string,"p_data_base64": string,"p_filename": string,"p_fingerprint": string,"p_kind": string }; Returns: Json
                           },
"detach_answer_artifact":
{ Args: { "p_artifact_id": string }; Returns: Json
                           },
"due_attempts":
{ Args: { "p_limit"?: number }; Returns: {
              "attempt_id": string,"deadline_at": string,"grace_sec": number
            }[]
                           },
"due_result_releases":
{ Args: { "p_limit"?: number }; Returns: {
              "closes_at": string,"held": number,"schedule_id": string
            }[]
                           },
"due_sections":
{ Args: { "p_attempt_id"?: string,"p_limit"?: number }; Returns: {
              "attempt_id": string,"deadline_at": string,"grace_sec": number,"section_id": string
            }[]
                           },
"enter_attempt_section":
{ Args: { "p_attempt_id": string,"p_section_id": string,"p_session_id"?: string }; Returns: Json
                           },
"extend_attempt":
{ Args: { "p_attempt_id": string,"p_extra_sec": number,"p_reason"?: string }; Returns: Json
                           },
"finalize_attempt":
{ Args: { "p_attempt_id": string,"p_reason"?: string }; Returns: Json
                           },
"finish_attempt_section":
{ Args: { "p_attempt_id": string,"p_section_id": string,"p_session_id"?: string }; Returns: Json
                           },
"get_answer_key":
{ Args: { "p_question_version_id": string }; Returns: Json
                           },
"get_attempt_captures":
{ Args: { "p_attempt_id": string,"p_default_retention_days"?: number,"p_limit"?: number }; Returns: Json
                           },
"get_attempt_grading_inputs":
{ Args: { "p_attempt_id": string }; Returns: {
              "answer_key": Json,"attempt_item_id": string,"item_position": number,"manual_criteria": Json,"manual_feedback": string,"manual_score": number,"max_marks": number,"negative_marks": number,"payload_jsonb": Json,"question_version_id": string,"response_value": Json,"section_id": string,"section_ord": number,"section_scoring_jsonb": Json,"section_title": string,"type": string
            }[]
                           },
"get_attempt_integrity":
{ Args: { "p_attempt_id": string,"p_session_id"?: string }; Returns: Json
                           },
"get_attempt_questions":
{ Args: { "p_attempt_id": string }; Returns: {
              "attempt_item_id": string,"attempt_seed": string,"item_position": number,"max_marks": number,"negative_marks": number,"option_order": (number)[],"payload_jsonb": Json,"question_version_id": string,"section_id": string,"shuffle_presentation": boolean,"stem_rich": string,"type": string
            }[]
                           },
"get_attempt_result_summary":
{ Args: { "p_attempt_id": string }; Returns: Json
                           },
"get_attempt_review":
{ Args: { "p_attempt_id": string }; Returns: {
              "answer_key": Json,"attempt_item_id": string,"attempt_seed": string,"item_position": number,"max_marks": number,"option_order": (number)[],"payload_jsonb": Json,"question_version_id": string,"response_value": Json,"rubric_jsonb": Json,"score": number,"section_id": string,"section_title": string,"shuffle_presentation": boolean,"stem_rich": string,"type": string
            }[]
                           },
"get_attempt_sections":
{ Args: { "p_attempt_id": string }; Returns: Json
                           },
"get_code_run_results":
{ Args: { "p_submission_id": string }; Returns: Json
                           },
"get_exam_seb_status":
{ Args: { "p_exam_version_id": string }; Returns: Json
                           },
"get_grading_item":
{ Args: { "p_attempt_item_id": string }; Returns: Json
                           },
"get_item_artifacts":
{ Args: { "p_attempt_item_id": string }; Returns: {
              "bytes": number,"capture_method": string,"created_at": string,"file_name": string,"id": string,"kind": string,"mime": string,"scan_detail": string,"scan_status": string
            }[]
                           },
"get_my_results":
{ Args: Record<PropertyKey, never>; Returns: {
              "answered": number,"attempt_id": string,"closes_at": string,"correct": number,"exam_title": string,"item_count": number,"max_total": number,"opens_at": string,"released_at": string,"schedule_id": string,"section_scores_jsonb": Json,"session_name": string,"show_breakdown": boolean,"show_correct_answers": boolean,"show_score": boolean,"submitted_at": string,"timezone": string,"total": number,"unanswered": number
            }[]
                           },
"get_question_rubric":
{ Args: { "p_question_version_id": string }; Returns: Json
                           },
"grant_user_role":
{ Args: { "p_reason"?: string,"p_role_key": string,"p_scope_id"?: string,"p_scope_type"?: string,"p_user_id": string }; Returns: Json
                           },
"import_questions_batch":
{ Args: { "p_bank_id": string,"p_file_name"?: string,"p_fingerprint"?: string,"p_rows": Json,"p_source"?: string }; Returns: Json
                           },
"issue_capture_token":
{ Args: { "p_attempt_item_id": string,"p_max_uses"?: number,"p_token_hash": string,"p_ttl_sec"?: number }; Returns: Json
                           },
"lock_due_sections":
{ Args: { "p_attempt_id"?: string,"p_limit"?: number }; Returns: Json
                           },
"login_throttle_fail":
{ Args: { "p_account_key": string,"p_ip_key": string,"p_lock_sec"?: number,"p_reset_count"?: boolean }; Returns: Json
                           },
"login_throttle_reset":
{ Args: { "p_account_key": string,"p_ip_key": string }; Returns: undefined
                           },
"login_throttle_state":
{ Args: { "p_account_key": string,"p_ip_key": string }; Returns: Json
                           },
"mark_result_email":
{ Args: { "p_attempt_id": string,"p_error"?: string,"p_message_id"?: string,"p_provider"?: string,"p_status": string }; Returns: undefined
                           },
"open_code_submission":
{ Args: { "p_attempt_item_id": string,"p_kind": string,"p_language_key": string,"p_limits"?: Json,"p_max_runs"?: number,"p_min_interval_sec"?: number,"p_session_id"?: string,"p_source": string,"p_source_sha256": string,"p_window_sec"?: number }; Returns: Json
                           },
"pause_attempt":
{ Args: { "p_attempt_id": string,"p_reason"?: string }; Returns: Json
                           },
"pending_artifact_scans":
{ Args: { "p_limit"?: number }; Returns: {
              "artifact_id": string,"bytes": number,"mime": string,"storage_key": string
            }[]
                           },
"pending_import_drafts":
{ Args: { "p_limit"?: number }; Returns: {
              "created_at": string,"draft_id": string,"status": string
            }[]
                           },
"pending_result_emails":
{ Args: { "p_limit"?: number }; Returns: {
              "attempt_id": string,"released_at": string,"schedule_id": string,"user_id": string
            }[]
                           },
"provision_candidate":
{ Args: { "p_email": string,"p_full_name"?: string,"p_phone"?: string,"p_user_id": string }; Returns: Json
                           },
"provision_sso_identity":
{ Args: { "p_claims"?: Json,"p_email"?: string,"p_grants"?: Json,"p_org_id"?: string,"p_provider": string,"p_subject": string,"p_user_id": string }; Returns: Json
                           },
"publish_exam_version":
{ Args: { "p_exam_version_id": string,"p_summary"?: Json }; Returns: Json
                           },
"publish_question_version":
{ Args: { "p_question_id": string,"p_version_id": string }; Returns: undefined
                           },
"purge_attempt_captures":
{ Args: { "p_attempt_id": string,"p_reason"?: string }; Returns: Json
                           },
"purge_expired_captures":
{ Args: { "p_default_retention_days"?: number,"p_limit"?: number }; Returns: Json
                           },
"read_import_draft_file":
{ Args: { "p_draft_id": string }; Returns: string
                           },
"record_artifact_scan":
{ Args: { "p_artifact_id": string,"p_detail"?: string,"p_status": string }; Returns: Json
                           },
"record_audit_event":
{ Args: { "p_action": string,"p_after"?: Json,"p_before"?: Json,"p_entity": string,"p_entity_id"?: string,"p_ip"?: unknown,"p_user_agent"?: string }; Returns: number
                           },
"record_grader_mark":
{ Args: { "p_attempt_item_id": string,"p_criteria"?: Json,"p_feedback"?: string,"p_is_reconciliation"?: boolean,"p_resolved_score"?: number,"p_score": number,"p_task_status"?: string }; Returns: Json
                           },
"record_identity_consent":
{ Args: { "p_alternative"?: string,"p_attempt_id": string,"p_decision": string }; Returns: Json
                           },
"record_integrity_event":
{ Args: { "p_attempt_id": string,"p_client_ts"?: string,"p_coalesce_sec"?: number,"p_countable"?: boolean,"p_detail"?: Json,"p_ip"?: unknown,"p_session_id"?: string,"p_type": string,"p_user_agent"?: string }; Returns: Json
                           },
"record_login_lock":
{ Args: { "p_account_key": string,"p_ip_key": string,"p_lock_sec": number }; Returns: undefined
                           },
"record_proctor_snapshot":
{ Args: { "p_alt_text": string,"p_attempt_id": string,"p_bytes": number,"p_cap": number,"p_client_ts"?: string,"p_flags"?: Json,"p_mime": string,"p_min_gap_sec": number,"p_sha256": string,"p_storage_key": string }; Returns: Json
                           },
"record_seb_decision":
{ Args: { "p_accepted": boolean,"p_attempt_id": string,"p_coalesce_sec"?: number,"p_detail"?: Json,"p_reason"?: string }; Returns: Json
                           },
"release_failed_result_email":
{ Args: { "p_attempt_id": string }; Returns: boolean
                           },
"release_schedule_results":
{ Args: { "p_schedule_id": string,"p_trigger"?: string }; Returns: Json
                           },
"reopen_attempt":
{ Args: { "p_allowance_sec"?: number,"p_attempt_id": string,"p_reason"?: string }; Returns: Json
                           },
"request_schedule_analytics":
{ Args: { "p_schedule_id": string }; Returns: Json
                           },
"resolve_capture_token":
{ Args: { "p_token_hash": string }; Returns: {
              "attached": number,"attempt_id": string,"attempt_item_id": string,"expires_at": string,"question_position": number,"question_type": string,"remaining_uses": number,"user_id": string
            }[]
                           },
"resume_attempt":
{ Args: { "p_attempt_id": string,"p_reason"?: string }; Returns: Json
                           },
"revoke_user_role":
{ Args: { "p_reason"?: string,"p_role_key": string,"p_scope_id"?: string,"p_scope_type"?: string,"p_user_id": string }; Returns: Json
                           },
"save_import_draft_rows":
{ Args: { "p_draft_id": string,"p_rows": Json }; Returns: Json
                           },
"save_response":
{ Args: { "p_attempt_item_id": string,"p_client_ts"?: string,"p_flagged"?: boolean,"p_idempotency_key": string,"p_seq": number,"p_session_id"?: string,"p_value": Json,"p_visited"?: boolean }; Returns: Json
                           },
"schedule_delivery_policy":
{ Args: { "p_schedule_id": string }; Returns: Json
                           },
"schedule_delivery_stats":
{ Args: { "p_schedule_id": string }; Returns: Json
                           },
"schedule_grading_progress":
{ Args: { "p_schedule_id": string }; Returns: Json
                           },
"schedule_live_view":
{ Args: { "p_schedule_id": string }; Returns: {
              "answered": number,"attempt_id": string,"counted_events": number,"deadline_at": string,"email": string,"flagged": number,"full_name": string,"has_session": boolean,"last_event_at": string,"last_event_type": string,"last_seen_at": string,"paused": boolean,"paused_total_sec": number,"reopened_count": number,"started_at": string,"status": string,"submit_reason": string,"submitted_at": string,"total_items": number,"user_id": string
            }[]
                           },
"set_exam_seb_config":
{ Args: { "p_browser_exam_keys"?: (string)[],"p_clear_quit_password"?: boolean,"p_config_key"?: string,"p_config_xml"?: string,"p_exam_version_id": string,"p_quit_password_hash"?: string,"p_start_url"?: string }; Returns: Json
                           },
"set_sso_role_mapping":
{ Args: { "p_claim": string,"p_claim_value": string,"p_org_id": string,"p_provider": string,"p_remove"?: boolean,"p_role_key": string,"p_scope_id"?: string,"p_scope_type"?: string }; Returns: Json
                           },
"sso_role_mappings_for":
{ Args: { "p_org_id": string,"p_provider": string }; Returns: {
              "claim": string,"claim_value": string,"role_key": string,"scope_id": string,"scope_type": string
            }[]
                           },
"sso_user_for_subject":
{ Args: { "p_provider": string,"p_subject": string }; Returns: Json
                           },
"start_attempt":
{ Args: { "p_allowance_sec": number,"p_attempt_id": string }; Returns: Json
                           },
"suspend_attempt":
{ Args: { "p_attempt_id": string,"p_detail"?: Json }; Returns: Json
                           },
"unlock_login":
{ Args: { "p_ip"?: string,"p_reason"?: string,"p_user_id": string }; Returns: Json
                           },
"upsert_schedule_analytics":
{ Args: { "p_error"?: string,"p_kind": string,"p_payload"?: Json,"p_sample_size"?: number,"p_schedule_id": string,"p_status": string }; Returns: undefined
                           },
"verify_attempt_identity":
{ Args: { "p_attempt_id": string,"p_note"?: string,"p_verdict": string }; Returns: Json
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "public": {
          Enums: {
            
          }
        }
} as const
