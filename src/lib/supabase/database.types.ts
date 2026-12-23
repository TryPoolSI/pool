
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {

  "public": {
          Tables: {
            "account_details": {
                  Row: {
                    "home_address": string | null,"id": string,"phone": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "home_address"?: string | null,"id": string,"phone"?: string | null
                  }
                  Update: {
                    "home_address"?: string | null,"id"?: string,"phone"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "account_details_id_fkey"
      columns: ["id"]
isOneToOne: true
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"calendar_feed_tokens": {
                  Row: {
                    "created_at": string,"include_invited": boolean,"revoked_at": string | null,"rotated_at": string,"token_digest": string,"token_last4": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"include_invited"?: boolean,"revoked_at"?: string | null,"rotated_at"?: string,"token_digest": string,"token_last4": string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"include_invited"?: boolean,"revoked_at"?: string | null,"rotated_at"?: string,"token_digest"?: string,"token_last4"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "calendar_feed_tokens_user_id_fkey"
      columns: ["user_id"]
isOneToOne: true
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"child_handoff_adults": {
                  Row: {
                    "adult_family_id": string,"adult_id": string,"approved_by": string,"child_family_id": string,"child_id": string,"circle_id": string,"revoked_at": string | null,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "adult_family_id": string,"adult_id": string,"approved_by": string,"child_family_id": string,"child_id": string,"circle_id": string,"revoked_at"?: string | null,"version"?: number
                  }
                  Update: {
                    "adult_family_id"?: string,"adult_id"?: string,"approved_by"?: string,"child_family_id"?: string,"child_id"?: string,"circle_id"?: string,"revoked_at"?: string | null,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "child_handoff_adults_child_family_id_approved_by_fkey"
      columns: ["child_family_id","approved_by"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "child_handoff_adults_child_id_child_family_id_fkey"
      columns: ["child_id","child_family_id"]
isOneToOne: false
      referencedRelation: "children"
      referencedColumns: ["id","family_id"]
    },{
      foreignKeyName: "child_handoff_adults_circle_id_adult_family_id_adult_id_fkey"
      columns: ["circle_id","adult_family_id","adult_id"]
isOneToOne: false
      referencedRelation: "circle_handoff_preferences"
      referencedColumns: ["circle_id","family_id","adult_id"]
    },{
      foreignKeyName: "child_handoff_adults_circle_id_child_family_id_fkey"
      columns: ["circle_id","child_family_id"]
isOneToOne: false
      referencedRelation: "circle_families"
      referencedColumns: ["circle_id","family_id"]
    }
                  ]
                },"children": {
                  Row: {
                    "created_at": string,"display_name": string,"family_id": string,"id": string,"revision": number,"seat_requirement": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"display_name": string,"family_id": string,"id": string,"revision"?: number,"seat_requirement": string
                  }
                  Update: {
                    "created_at"?: string,"display_name"?: string,"family_id"?: string,"id"?: string,"revision"?: number,"seat_requirement"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "children_family_id_fkey"
      columns: ["family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    }
                  ]
                },"circle_families": {
                  Row: {
                    "circle_id": string,"family_id": string,"joined_at": string,"removed_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "circle_id": string,"family_id": string,"joined_at"?: string,"removed_at"?: string | null
                  }
                  Update: {
                    "circle_id"?: string,"family_id"?: string,"joined_at"?: string,"removed_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "circle_families_circle_id_fkey"
      columns: ["circle_id"]
isOneToOne: false
      referencedRelation: "circles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "circle_families_family_id_fkey"
      columns: ["family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    }
                  ]
                },"circle_handoff_preferences": {
                  Row: {
                    "adult_id": string,"available": boolean,"circle_id": string,"family_id": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "adult_id": string,"available": boolean,"circle_id": string,"family_id": string,"version"?: number
                  }
                  Update: {
                    "adult_id"?: string,"available"?: boolean,"circle_id"?: string,"family_id"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "circle_handoff_preferences_circle_id_family_id_fkey"
      columns: ["circle_id","family_id"]
isOneToOne: false
      referencedRelation: "circle_families"
      referencedColumns: ["circle_id","family_id"]
    },{
      foreignKeyName: "circle_handoff_preferences_family_id_adult_id_fkey"
      columns: ["family_id","adult_id"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    }
                  ]
                },"circles": {
                  Row: {
                    "coordinator_family_id": string,"coordinator_id": string,"created_at": string,"id": string,"name": string
                  }
                  ComputedFields: never
                  Insert: {
                    "coordinator_family_id": string,"coordinator_id": string,"created_at"?: string,"id"?: string,"name": string
                  }
                  Update: {
                    "coordinator_family_id"?: string,"coordinator_id"?: string,"created_at"?: string,"id"?: string,"name"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "circles_coordinator_family_id_coordinator_id_fkey"
      columns: ["coordinator_family_id","coordinator_id"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    }
                  ]
                },"driver_assignments": {
                  Row: {
                    "confirmed_at": string,"driver_id": string,"ends_at": string,"id": string,"proposal_id": string,"release_reason": string | null,"released_at": string | null,"ride_id": string,"ride_revision": number,"starts_at": string,"vehicle_id": string,"vehicle_version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "confirmed_at"?: string,"driver_id": string,"ends_at": string,"id"?: string,"proposal_id": string,"release_reason"?: string | null,"released_at"?: string | null,"ride_id": string,"ride_revision": number,"starts_at": string,"vehicle_id": string,"vehicle_version": number
                  }
                  Update: {
                    "confirmed_at"?: string,"driver_id"?: string,"ends_at"?: string,"id"?: string,"proposal_id"?: string,"release_reason"?: string | null,"released_at"?: string | null,"ride_id"?: string,"ride_revision"?: number,"starts_at"?: string,"vehicle_id"?: string,"vehicle_version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "driver_assignments_proposal_id_ride_id_ride_revision_drive_fkey"
      columns: ["proposal_id","ride_id","ride_revision","driver_id","vehicle_id","vehicle_version"]
isOneToOne: false
      referencedRelation: "driver_proposals"
      referencedColumns: ["id","ride_id","ride_revision","driver_id","vehicle_id","vehicle_version"]
    }
                  ]
                },"driver_proposals": {
                  Row: {
                    "accepted_at": string | null,"available_seats": number | null,"closed_at": string | null,"created_at": string,"deadline": string,"driver_family_id": string,"driver_id": string,"id": string,"is_driver_offer": boolean,"mode": string,"nominated_by": string,"nominating_family_id": string,"original_assignment_id": string | null,"original_assignment_revision": number | null,"request_order": number,"restraints_confirmed": boolean,"ride_id": string,"ride_revision": number,"roster": NonNullable<Json>,"status": string,"vehicle_change_from_proposal_id": string | null,"vehicle_id": string,"vehicle_version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "accepted_at"?: string | null,"available_seats"?: number | null,"closed_at"?: string | null,"created_at"?: string,"deadline": string,"driver_family_id": string,"driver_id": string,"id": string,"is_driver_offer"?: boolean,"mode"?: string,"nominated_by": string,"nominating_family_id": string,"original_assignment_id"?: string | null,"original_assignment_revision"?: number | null,"request_order"?: never,"restraints_confirmed"?: boolean,"ride_id": string,"ride_revision": number,"roster": NonNullable<Json>,"status"?: string,"vehicle_change_from_proposal_id"?: string | null,"vehicle_id": string,"vehicle_version": number
                  }
                  Update: {
                    "accepted_at"?: string | null,"available_seats"?: number | null,"closed_at"?: string | null,"created_at"?: string,"deadline"?: string,"driver_family_id"?: string,"driver_id"?: string,"id"?: string,"is_driver_offer"?: boolean,"mode"?: string,"nominated_by"?: string,"nominating_family_id"?: string,"original_assignment_id"?: string | null,"original_assignment_revision"?: number | null,"request_order"?: never,"restraints_confirmed"?: boolean,"ride_id"?: string,"ride_revision"?: number,"roster"?: NonNullable<Json>,"status"?: string,"vehicle_change_from_proposal_id"?: string | null,"vehicle_id"?: string,"vehicle_version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "driver_proposals_driver_family_id_driver_id_fkey"
      columns: ["driver_family_id","driver_id"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "driver_proposals_nominated_by_fkey"
      columns: ["nominated_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "driver_proposals_nominating_family_id_fkey"
      columns: ["nominating_family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "driver_proposals_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "driver_proposals_vehicle_change_from_proposal_id_fkey"
      columns: ["vehicle_change_from_proposal_id"]
isOneToOne: false
      referencedRelation: "driver_proposals"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "driver_proposals_vehicle_id_driver_id_fkey"
      columns: ["vehicle_id","driver_id"]
isOneToOne: false
      referencedRelation: "vehicles"
      referencedColumns: ["id","driver_id"]
    },{
      foreignKeyName: "replacement_origin"
      columns: ["original_assignment_id","ride_id","original_assignment_revision"]
isOneToOne: false
      referencedRelation: "driver_assignments"
      referencedColumns: ["id","ride_id","ride_revision"]
    }
                  ]
                },"families": {
                  Row: {
                    "created_at": string,"id": string,"name": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"name": string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"name"?: string
                  }
                  Relationships: [

                  ]
                },"family_members": {
                  Row: {
                    "family_id": string,"joined_at": string,"removed_at": string | null,"role": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "family_id": string,"joined_at"?: string,"removed_at"?: string | null,"role": string,"user_id": string
                  }
                  Update: {
                    "family_id"?: string,"joined_at"?: string,"removed_at"?: string | null,"role"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "family_members_family_id_fkey"
      columns: ["family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "family_members_user_id_fkey"
      columns: ["user_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    }
                  ]
                },"invitations": {
                  Row: {
                    "accepted_family_id": string | null,"circle_id": string | null,"code_digest": string | null,"consumed_at": string | null,"consumed_by": string | null,"created_at": string,"created_by": string,"declined_at": string | null,"delivery_mode": string,"email": string | null,"expires_at": string,"family_id": string | null,"id": string,"kind": string,"recipient_code_last4": string | null,"recipient_id": string | null,"revoked_at": string | null,"token_digest": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "accepted_family_id"?: string | null,"circle_id"?: string | null,"code_digest"?: string | null,"consumed_at"?: string | null,"consumed_by"?: string | null,"created_at"?: string,"created_by": string,"declined_at"?: string | null,"delivery_mode"?: string,"email"?: string | null,"expires_at"?: string,"family_id"?: string | null,"id"?: string,"kind": string,"recipient_code_last4"?: string | null,"recipient_id"?: string | null,"revoked_at"?: string | null,"token_digest"?: string | null
                  }
                  Update: {
                    "accepted_family_id"?: string | null,"circle_id"?: string | null,"code_digest"?: string | null,"consumed_at"?: string | null,"consumed_by"?: string | null,"created_at"?: string,"created_by"?: string,"declined_at"?: string | null,"delivery_mode"?: string,"email"?: string | null,"expires_at"?: string,"family_id"?: string | null,"id"?: string,"kind"?: string,"recipient_code_last4"?: string | null,"recipient_id"?: string | null,"revoked_at"?: string | null,"token_digest"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "invitations_accepted_family_id_fkey"
      columns: ["accepted_family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invitations_circle_id_fkey"
      columns: ["circle_id"]
isOneToOne: false
      referencedRelation: "circles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invitations_consumed_by_fkey"
      columns: ["consumed_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invitations_created_by_fkey"
      columns: ["created_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "invitations_family_id_fkey"
      columns: ["family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    }
                  ]
                },"personal_codes": {
                  Row: {
                    "code": string,"code_digest": string,"created_at": string,"rotated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "code": string,"code_digest": string,"created_at"?: string,"rotated_at"?: string,"user_id": string
                  }
                  Update: {
                    "code"?: string,"code_digest"?: string,"created_at"?: string,"rotated_at"?: string,"user_id"?: string
                  }
                  Relationships: [

                  ]
                },"profiles": {
                  Row: {
                    "created_at": string,"display_name": string,"id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"display_name": string,"id": string
                  }
                  Update: {
                    "created_at"?: string,"display_name"?: string,"id"?: string
                  }
                  Relationships: [

                  ]
                },"replacement_events": {
                  Row: {
                    "actor_id": string,"actor_name": string,"id": number,"kind": string,"occurred_at": string,"proposal_id": string,"ride_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "actor_id": string,"actor_name": string,"id"?: never,"kind": string,"occurred_at"?: string,"proposal_id": string,"ride_id": string
                  }
                  Update: {
                    "actor_id"?: string,"actor_name"?: string,"id"?: never,"kind"?: string,"occurred_at"?: string,"proposal_id"?: string,"ride_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "replacement_events_actor_id_fkey"
      columns: ["actor_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "replacement_events_proposal_id_fkey"
      columns: ["proposal_id"]
isOneToOne: false
      referencedRelation: "driver_proposals"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "replacement_events_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id"]
    }
                  ]
                },"ride_checkins": {
                  Row: {
                    "author_id": string,"author_role": string,"created_at": string,"id": string,"note": string | null,"preset": string,"ride_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "author_id": string,"author_role": string,"created_at"?: string,"id"?: string,"note"?: string | null,"preset": string,"ride_id": string
                  }
                  Update: {
                    "author_id"?: string,"author_role"?: string,"created_at"?: string,"id"?: string,"note"?: string | null,"preset"?: string,"ride_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_checkins_author_id_fkey"
      columns: ["author_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "ride_checkins_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id"]
    }
                  ]
                },"ride_driver_consents": {
                  Row: {
                    "child_id": string,"consented_at": string,"driver_id": string,"family_id": string,"guardian_id": string,"proposal_id": string,"revoked_at": string | null,"ride_id": string,"ride_revision": number,"vehicle_id": string,"vehicle_version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "child_id": string,"consented_at"?: string,"driver_id": string,"family_id": string,"guardian_id": string,"proposal_id": string,"revoked_at"?: string | null,"ride_id": string,"ride_revision": number,"vehicle_id": string,"vehicle_version": number
                  }
                  Update: {
                    "child_id"?: string,"consented_at"?: string,"driver_id"?: string,"family_id"?: string,"guardian_id"?: string,"proposal_id"?: string,"revoked_at"?: string | null,"ride_id"?: string,"ride_revision"?: number,"vehicle_id"?: string,"vehicle_version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_driver_consents_child_id_family_id_fkey"
      columns: ["child_id","family_id"]
isOneToOne: false
      referencedRelation: "children"
      referencedColumns: ["id","family_id"]
    },{
      foreignKeyName: "ride_driver_consents_family_id_guardian_id_fkey"
      columns: ["family_id","guardian_id"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "ride_driver_consents_proposal_id_ride_id_ride_revision_dri_fkey"
      columns: ["proposal_id","ride_id","ride_revision","driver_id","vehicle_id","vehicle_version"]
isOneToOne: false
      referencedRelation: "driver_proposals"
      referencedColumns: ["id","ride_id","ride_revision","driver_id","vehicle_id","vehicle_version"]
    }
                  ]
                },"ride_event_requests": {
                  Row: {
                    "acknowledged_at": string,"actor_id": string,"child_id": string,"event_id": string,"kind": string,"previous_version": number,"request_id": string,"ride_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "acknowledged_at"?: string,"actor_id": string,"child_id": string,"event_id": string,"kind": string,"previous_version": number,"request_id": string,"ride_id": string
                  }
                  Update: {
                    "acknowledged_at"?: string,"actor_id"?: string,"child_id"?: string,"event_id"?: string,"kind"?: string,"previous_version"?: number,"request_id"?: string,"ride_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_event_requests_event_id_ride_id_child_id_kind_previou_fkey"
      columns: ["event_id","ride_id","child_id","kind","previous_version","actor_id"]
isOneToOne: false
      referencedRelation: "ride_events"
      referencedColumns: ["request_id","ride_id","child_id","kind","previous_version","actor_id"]
    }
                  ]
                },"ride_events": {
                  Row: {
                    "actor_id": string,"actor_name": string,"child_id": string,"kind": string,"occurred_at": string,"previous_version": number,"request_id": string,"ride_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "actor_id": string,"actor_name": string,"child_id": string,"kind": string,"occurred_at"?: string,"previous_version": number,"request_id": string,"ride_id": string
                  }
                  Update: {
                    "actor_id"?: string,"actor_name"?: string,"child_id"?: string,"kind"?: string,"occurred_at"?: string,"previous_version"?: number,"request_id"?: string,"ride_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_events_actor_id_fkey"
      columns: ["actor_id"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "ride_events_ride_id_child_id_fkey"
      columns: ["ride_id","child_id"]
isOneToOne: false
      referencedRelation: "ride_handoffs"
      referencedColumns: ["ride_id","child_id"]
    },{
      foreignKeyName: "ride_events_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: false
      referencedRelation: "ride_trips"
      referencedColumns: ["ride_id"]
    }
                  ]
                },"ride_families": {
                  Row: {
                    "circle_id": string,"family_id": string,"responded_at": string | null,"ride_id": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "circle_id": string,"family_id": string,"responded_at"?: string | null,"ride_id": string,"status": string
                  }
                  Update: {
                    "circle_id"?: string,"family_id"?: string,"responded_at"?: string | null,"ride_id"?: string,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_families_circle_id_family_id_fkey"
      columns: ["circle_id","family_id"]
isOneToOne: false
      referencedRelation: "circle_families"
      referencedColumns: ["circle_id","family_id"]
    },{
      foreignKeyName: "ride_families_ride_id_circle_id_fkey"
      columns: ["ride_id","circle_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id","circle_id"]
    }
                  ]
                },"ride_handoff_requests": {
                  Row: {
                    "accepted_at": string | null,"adult_family_id": string,"adult_id": string,"child_family_id": string,"child_id": string,"circle_id": string,"closed_at": string | null,"closed_reason": string | null,"created_at": string,"creation_revision": number,"creation_version": number,"enrollment_id": string,"id": string,"reply_deadline": string,"requested_by": string,"ride_id": string,"status": string,"terms": string
                  }
                  ComputedFields: never
                  Insert: {
                    "accepted_at"?: string | null,"adult_family_id": string,"adult_id": string,"child_family_id": string,"child_id": string,"circle_id": string,"closed_at"?: string | null,"closed_reason"?: string | null,"created_at": string,"creation_revision": number,"creation_version": number,"enrollment_id": string,"id": string,"reply_deadline": string,"requested_by": string,"ride_id": string,"status"?: string,"terms": string
                  }
                  Update: {
                    "accepted_at"?: string | null,"adult_family_id"?: string,"adult_id"?: string,"child_family_id"?: string,"child_id"?: string,"circle_id"?: string,"closed_at"?: string | null,"closed_reason"?: string | null,"created_at"?: string,"creation_revision"?: number,"creation_version"?: number,"enrollment_id"?: string,"id"?: string,"reply_deadline"?: string,"requested_by"?: string,"ride_id"?: string,"status"?: string,"terms"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_handoff_requests_child_family_id_requested_by_fkey"
      columns: ["child_family_id","requested_by"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "ride_handoff_requests_child_id_child_family_id_fkey"
      columns: ["child_id","child_family_id"]
isOneToOne: false
      referencedRelation: "children"
      referencedColumns: ["id","family_id"]
    },{
      foreignKeyName: "ride_handoff_requests_child_id_circle_id_adult_id_adult_fa_fkey"
      columns: ["child_id","circle_id","adult_id","adult_family_id"]
isOneToOne: false
      referencedRelation: "child_handoff_adults"
      referencedColumns: ["child_id","circle_id","adult_id","adult_family_id"]
    },{
      foreignKeyName: "ride_handoff_requests_ride_id_child_family_id_fkey"
      columns: ["ride_id","child_family_id"]
isOneToOne: false
      referencedRelation: "ride_families"
      referencedColumns: ["ride_id","family_id"]
    },{
      foreignKeyName: "ride_handoff_requests_ride_id_circle_id_fkey"
      columns: ["ride_id","circle_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id","circle_id"]
    }
                  ]
                },"ride_handoffs": {
                  Row: {
                    "arrived_at": string | null,"child_id": string,"completed_at": string | null,"designated_at": string,"designated_by": string,"external_request_id": string | null,"family_id": string,"picked_up_at": string | null,"recipient_id": string | null,"recipient_kind": string,"recipient_name": string | null,"ride_id": string,"status": string,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "arrived_at"?: string | null,"child_id": string,"completed_at"?: string | null,"designated_at"?: string,"designated_by": string,"external_request_id"?: string | null,"family_id": string,"picked_up_at"?: string | null,"recipient_id"?: string | null,"recipient_kind"?: string,"recipient_name"?: string | null,"ride_id": string,"status"?: string,"version"?: number
                  }
                  Update: {
                    "arrived_at"?: string | null,"child_id"?: string,"completed_at"?: string | null,"designated_at"?: string,"designated_by"?: string,"external_request_id"?: string | null,"family_id"?: string,"picked_up_at"?: string | null,"recipient_id"?: string | null,"recipient_kind"?: string,"recipient_name"?: string | null,"ride_id"?: string,"status"?: string,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "handoff_bound_request"
      columns: ["external_request_id","ride_id","child_id","family_id","designated_by"]
isOneToOne: false
      referencedRelation: "ride_handoff_requests"
      referencedColumns: ["id","ride_id","child_id","child_family_id","requested_by"]
    },{
      foreignKeyName: "ride_handoffs_family_id_designated_by_fkey"
      columns: ["family_id","designated_by"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "ride_handoffs_family_id_recipient_id_fkey"
      columns: ["family_id","recipient_id"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "ride_handoffs_ride_id_child_id_family_id_fkey"
      columns: ["ride_id","child_id","family_id"]
isOneToOne: false
      referencedRelation: "ride_riders"
      referencedColumns: ["ride_id","child_id","family_id"]
    }
                  ]
                },"ride_locations": {
                  Row: {
                    "destination": string,"pickup": string,"ride_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "destination": string,"pickup": string,"ride_id": string
                  }
                  Update: {
                    "destination"?: string,"pickup"?: string,"ride_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_locations_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: true
      referencedRelation: "rides"
      referencedColumns: ["id"]
    }
                  ]
                },"ride_planning_preferences": {
                  Row: {
                    "preselect_original_families": boolean,"return_buffer_minutes": number,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "preselect_original_families"?: boolean,"return_buffer_minutes"?: number,"user_id": string
                  }
                  Update: {
                    "preselect_original_families"?: boolean,"return_buffer_minutes"?: number,"user_id"?: string
                  }
                  Relationships: [

                  ]
                },"ride_riders": {
                  Row: {
                    "child_id": string,"display_name": string,"enrollment_id": string,"family_id": string,"ride_id": string,"seat_requirement": string
                  }
                  ComputedFields: never
                  Insert: {
                    "child_id": string,"display_name": string,"enrollment_id"?: string,"family_id": string,"ride_id": string,"seat_requirement": string
                  }
                  Update: {
                    "child_id"?: string,"display_name"?: string,"enrollment_id"?: string,"family_id"?: string,"ride_id"?: string,"seat_requirement"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_riders_child_id_family_id_fkey"
      columns: ["child_id","family_id"]
isOneToOne: false
      referencedRelation: "children"
      referencedColumns: ["id","family_id"]
    },{
      foreignKeyName: "ride_riders_ride_id_family_id_fkey"
      columns: ["ride_id","family_id"]
isOneToOne: false
      referencedRelation: "ride_families"
      referencedColumns: ["ride_id","family_id"]
    }
                  ]
                },"ride_series": {
                  Row: {
                    "circle_id": string,"created_at": string,"created_by": string,"creation_digest": string,"creator_family_id": string,"id": string,"source_kind": string,"timezone": string,"title": string
                  }
                  ComputedFields: never
                  Insert: {
                    "circle_id": string,"created_at"?: string,"created_by": string,"creation_digest": string,"creator_family_id": string,"id": string,"source_kind": string,"timezone": string,"title": string
                  }
                  Update: {
                    "circle_id"?: string,"created_at"?: string,"created_by"?: string,"creation_digest"?: string,"creator_family_id"?: string,"id"?: string,"source_kind"?: string,"timezone"?: string,"title"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_series_circle_id_creator_family_id_fkey"
      columns: ["circle_id","creator_family_id"]
isOneToOne: false
      referencedRelation: "circle_families"
      referencedColumns: ["circle_id","family_id"]
    },{
      foreignKeyName: "ride_series_circle_id_fkey"
      columns: ["circle_id"]
isOneToOne: false
      referencedRelation: "circles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "ride_series_creator_family_id_created_by_fkey"
      columns: ["creator_family_id","created_by"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "ride_series_creator_family_id_fkey"
      columns: ["creator_family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    }
                  ]
                },"ride_stops": {
                  Row: {
                    "address": string,"child_id": string | null,"created_at": string,"family_id": string,"id": string,"kind": string,"label": string,"ride_id": string,"stop_order": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "address": string,"child_id"?: string | null,"created_at"?: string,"family_id": string,"id"?: string,"kind": string,"label": string,"ride_id": string,"stop_order": number,"updated_at"?: string
                  }
                  Update: {
                    "address"?: string,"child_id"?: string | null,"created_at"?: string,"family_id"?: string,"id"?: string,"kind"?: string,"label"?: string,"ride_id"?: string,"stop_order"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_stops_child_id_family_id_fkey"
      columns: ["child_id","family_id"]
isOneToOne: false
      referencedRelation: "children"
      referencedColumns: ["id","family_id"]
    },{
      foreignKeyName: "ride_stops_ride_id_family_id_fkey"
      columns: ["ride_id","family_id"]
isOneToOne: false
      referencedRelation: "ride_families"
      referencedColumns: ["ride_id","family_id"]
    },{
      foreignKeyName: "ride_stops_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: false
      referencedRelation: "rides"
      referencedColumns: ["id"]
    }
                  ]
                },"ride_trips": {
                  Row: {
                    "assignment_id": string,"completed_at": string | null,"ride_id": string,"ride_revision": number,"started_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "assignment_id": string,"completed_at"?: string | null,"ride_id": string,"ride_revision": number,"started_at"?: string
                  }
                  Update: {
                    "assignment_id"?: string,"completed_at"?: string | null,"ride_id"?: string,"ride_revision"?: number,"started_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ride_trips_assignment_id_ride_id_ride_revision_fkey"
      columns: ["assignment_id","ride_id","ride_revision"]
isOneToOne: false
      referencedRelation: "driver_assignments"
      referencedColumns: ["id","ride_id","ride_revision"]
    },{
      foreignKeyName: "ride_trips_ride_id_fkey"
      columns: ["ride_id"]
isOneToOne: true
      referencedRelation: "rides"
      referencedColumns: ["id"]
    }
                  ]
                },"rides": {
                  Row: {
                    "cancelled_at": string | null,"cancelled_by": string | null,"circle_id": string,"created_at": string,"created_by": string,"creation_digest": string,"creator_family_id": string,"destination_summary": string,"direction": string,"ends_at": string,"id": string,"multi_stop_dropoff": boolean,"multi_stop_pickup": boolean,"pickup_summary": string,"revision": number,"series_id": string | null,"starts_at": string,"timezone": string
                  }
                  ComputedFields: never
                  Insert: {
                    "cancelled_at"?: string | null,"cancelled_by"?: string | null,"circle_id": string,"created_at"?: string,"created_by": string,"creation_digest": string,"creator_family_id": string,"destination_summary": string,"direction": string,"ends_at": string,"id": string,"multi_stop_dropoff"?: boolean,"multi_stop_pickup"?: boolean,"pickup_summary": string,"revision"?: number,"series_id"?: string | null,"starts_at": string,"timezone": string
                  }
                  Update: {
                    "cancelled_at"?: string | null,"cancelled_by"?: string | null,"circle_id"?: string,"created_at"?: string,"created_by"?: string,"creation_digest"?: string,"creator_family_id"?: string,"destination_summary"?: string,"direction"?: string,"ends_at"?: string,"id"?: string,"multi_stop_dropoff"?: boolean,"multi_stop_pickup"?: boolean,"pickup_summary"?: string,"revision"?: number,"series_id"?: string | null,"starts_at"?: string,"timezone"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "rides_cancelled_by_fkey"
      columns: ["cancelled_by"]
isOneToOne: false
      referencedRelation: "profiles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "rides_circle_id_creator_family_id_fkey"
      columns: ["circle_id","creator_family_id"]
isOneToOne: false
      referencedRelation: "circle_families"
      referencedColumns: ["circle_id","family_id"]
    },{
      foreignKeyName: "rides_circle_id_fkey"
      columns: ["circle_id"]
isOneToOne: false
      referencedRelation: "circles"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "rides_creator_family_id_created_by_fkey"
      columns: ["creator_family_id","created_by"]
isOneToOne: false
      referencedRelation: "family_members"
      referencedColumns: ["family_id","user_id"]
    },{
      foreignKeyName: "rides_series_id_fkey"
      columns: ["series_id"]
isOneToOne: false
      referencedRelation: "ride_series"
      referencedColumns: ["id"]
    }
                  ]
                },"saved_routes": {
                  Row: {
                    "destination": string,"destination_summary": string,"family_id": string,"id": string,"name": string,"pickup": string,"pickup_summary": string
                  }
                  ComputedFields: never
                  Insert: {
                    "destination": string,"destination_summary": string,"family_id": string,"id": string,"name": string,"pickup": string,"pickup_summary": string
                  }
                  Update: {
                    "destination"?: string,"destination_summary"?: string,"family_id"?: string,"id"?: string,"name"?: string,"pickup"?: string,"pickup_summary"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "saved_routes_family_id_fkey"
      columns: ["family_id"]
isOneToOne: false
      referencedRelation: "families"
      referencedColumns: ["id"]
    }
                  ]
                },"vehicles": {
                  Row: {
                    "created_at": string,"driver_id": string,"id": string,"label": string,"passenger_seats": number,"retired_at": string | null,"version": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"driver_id": string,"id": string,"label": string,"passenger_seats": number,"retired_at"?: string | null,"version"?: number
                  }
                  Update: {
                    "created_at"?: string,"driver_id"?: string,"id"?: string,"label"?: string,"passenger_seats"?: number,"retired_at"?: string | null,"version"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "vehicles_driver_id_fkey"
      columns: ["driver_id"]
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
            "accept_account_invitation":
{ Args: { "p_display_name"?: string,"p_family_id"?: string,"p_id": string,"p_new_family_name"?: string }; Returns: string
                           },
"accept_driver_proposal":
{ Args: { "p_available_seats": number,"p_id": string,"p_restraints": boolean,"p_revision": number }; Returns: string
                           },
"accept_invitation":
{ Args: { "p_display_name"?: string,"p_family_id"?: string,"p_kind"?: string,"p_new_family_name"?: string,"p_token"?: string }; Returns: string
                           },
"accept_invitation_code":
{ Args: { "p_code": string,"p_display_name"?: string,"p_family_id"?: string,"p_new_family_name"?: string }; Returns: {
              "family_id": string,"status": string
            }[]
                           },
"calendar_feed_for_token":
{ Args: { "p_token_digest": string }; Returns: Json
                           },
"calendar_feed_status":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"cancel_driver_proposal":
{ Args: { "p_family_id": string,"p_id": string,"p_revision": number }; Returns: string
                           },
"cancel_ride":
{ Args: { "p_family_id": string,"p_revision": number,"p_ride_id": string }; Returns: number
                           },
"cancel_series_rides":
{ Args: { "p_family_id": string,"p_from_at"?: string,"p_series_id": string }; Returns: Json
                           },
"circle_driving_balance":
{ Args: { "p_circle_id": string,"p_days"?: number }; Returns: {
              "completed_drives": number,"family_id": string,"family_name": string,"upcoming_uncovered_rides": number,"window_days": number
            }[]
                           },
"circle_roster":
{ Args: { "p_circle_id": string }; Returns: {
              "family_id": string,"family_name": string
            }[]
                           },
"claim_open_drives":
{ Args: { "p_restraints": boolean,"p_ride_ids": (string)[],"p_ride_revisions": (number)[],"p_vehicle_id": string,"p_vehicle_version": number }; Returns: {
              "proposal_id": string,"reason": string,"ride_id": string,"status": string
            }[]
                           },
"claim_push_deliveries":
{ Args: { "p_limit"?: number }; Returns: Json
                           },
"claim_reminder_push_deliveries":
{ Args: { "p_limit"?: number,"p_reminder_kind": string,"p_ride_id": string,"p_user_id": string }; Returns: Json
                           },
"confirm_handoff":
{ Args: { "p_child_id": string,"p_request_id": string,"p_revision": number,"p_ride_id": string,"p_version": number }; Returns: string
                           },
"consent_for_own_children":
{ Args: { "p_child_ids": (string)[],"p_family_id": string,"p_id": string,"p_revision": number }; Returns: string
                           },
"create_circle":
{ Args: { "p_family_id": string,"p_name": string }; Returns: string
                           },
"create_family":
{ Args: { "p_display_name": string,"p_name": string }; Returns: string
                           },
"create_invitation":
{ Args: { "p_email": string,"p_kind": string,"p_scope_id": string }; Returns: {
              "invitation_id": string,"token": string
            }[]
                           },
"create_personal_code_invitation":
{ Args: { "p_kind": string,"p_personal_code": string,"p_scope_id": string }; Returns: {
              "invitation_id": string,"status": string
            }[]
                           },
"create_ride":
{ Args: { "p_child_ids": (string)[],"p_circle_id": string,"p_destination": string,"p_destination_summary": string,"p_direction": string,"p_dropoff_stop_address"?: string,"p_dropoff_stop_label"?: string,"p_ends_at": string,"p_family_id": string,"p_id": string,"p_invited_family_ids": (string)[],"p_multi_stop_dropoff"?: boolean,"p_multi_stop_pickup"?: boolean,"p_pickup": string,"p_pickup_stop_address"?: string,"p_pickup_stop_label"?: string,"p_pickup_summary": string,"p_starts_at": string,"p_timezone": string }; Returns: string
                           },
"create_ride_series":
{ Args: { "p_child_ids": (string)[],"p_circle_id": string,"p_family_id": string,"p_invited_family_ids": (string)[],"p_occurrences": Json,"p_series_id": string,"p_source_kind": string,"p_timezone": string,"p_title": string }; Returns: Json
                           },
"create_shareable_invitation":
{ Args: { "p_kind": string,"p_scope_id": string }; Returns: {
              "code": string,"expires_at": string,"invitation_id": string,"token": string
            }[]
                           },
"decline_driver_proposal":
{ Args: { "p_id": string,"p_revision": number }; Returns: string
                           },
"decline_invitation":
{ Args: { "p_id": string }; Returns: undefined
                           },
"designate_recipient":
{ Args: { "p_child_id": string,"p_recipient_id": string,"p_revision": number,"p_ride_id": string,"p_version": number }; Returns: number
                           },
"drive_offer_details":
{ Args: { "p_ride_ids": (string)[] }; Returns: {
              "booster_count": number,"child_seat_count": number,"ride_id": string,"ride_revision": number,"rider_count": number
            }[]
                           },
"driver_inbox":
{ Args: { "p_after_id"?: string,"p_after_start"?: string,"p_limit"?: number,"p_pending_only"?: boolean }; Returns: {
              "accepted_at": string,"available_seats": number,"booster_count": number,"cancelled_at": string,"child_seat_count": number,"consent_count": number,"coverage": string,"current_assignment_id": string,"current_assignment_release_reason": string,"current_assignment_revision": number,"current_driver_name": string,"current_proposal_id": string,"current_proposal_revision": number,"deadline": string,"destination_summary": string,"direction": string,"driver_id": string,"driver_name": string,"ends_at": string,"is_completed_driver": boolean,"is_current_driver": boolean,"is_driver": boolean,"mode": string,"passenger_seats": number,"pickup_summary": string,"proposal_id": string,"proposal_status": string,"restraints_confirmed": boolean,"ride_id": string,"ride_revision": number,"rider_count": number,"starts_at": string,"timezone": string,"vehicle_id": string,"vehicle_label": string,"vehicle_version": number
            }[]
                           },
"driver_options":
{ Args: { "p_ride_id": string }; Returns: {
              "display_name": string,"driver_family_id": string,"driver_id": string,"passenger_seats": number,"vehicle_id": string,"vehicle_label": string,"vehicle_version": number
            }[]
                           },
"driver_status":
{ Args: { "p_ride_id": string }; Returns: {
              "accepted_at": string,"available_seats": number,"booster_count": number,"cancelled_at": string,"child_seat_count": number,"consent_count": number,"coverage": string,"current_assignment_id": string,"current_assignment_release_reason": string,"current_assignment_revision": number,"current_driver_name": string,"current_proposal_id": string,"current_proposal_revision": number,"deadline": string,"destination_summary": string,"direction": string,"driver_id": string,"driver_name": string,"ends_at": string,"is_completed_driver": boolean,"is_current_driver": boolean,"is_driver": boolean,"mode": string,"passenger_seats": number,"pickup_summary": string,"proposal_id": string,"proposal_status": string,"restraints_confirmed": boolean,"ride_id": string,"ride_revision": number,"rider_count": number,"starts_at": string,"timezone": string,"vehicle_id": string,"vehicle_label": string,"vehicle_version": number
            }[]
                           },
"driver_statuses":
{ Args: { "p_ride_ids": (string)[] }; Returns: {
              "accepted_at": string,"available_seats": number,"booster_count": number,"cancelled_at": string,"child_seat_count": number,"consent_count": number,"coverage": string,"current_assignment_id": string,"current_assignment_release_reason": string,"current_assignment_revision": number,"current_driver_name": string,"current_proposal_id": string,"current_proposal_revision": number,"deadline": string,"destination_summary": string,"direction": string,"driver_id": string,"driver_name": string,"ends_at": string,"is_completed_driver": boolean,"is_current_driver": boolean,"is_driver": boolean,"mode": string,"passenger_seats": number,"pickup_summary": string,"proposal_id": string,"proposal_status": string,"restraints_confirmed": boolean,"ride_id": string,"ride_revision": number,"rider_count": number,"starts_at": string,"timezone": string,"vehicle_id": string,"vehicle_label": string,"vehicle_version": number
            }[]
                           },
"family_has_active_vehicle":
{ Args: { "p_family_id": string }; Returns: boolean
                           },
"handoff_candidates":
{ Args: { "p_child_id": string,"p_ride_id": string }; Returns: {
              "adult_family_id": string,"adult_id": string,"adult_name": string,"family_name": string
            }[]
                           },
"handoff_change_impact":
{ Args: { "p_adult_family_id": string,"p_adult_id": string,"p_child_id"?: string,"p_circle_id": string,"p_family_id": string }; Returns: {
              "affected_count": number,"fingerprint": string,"summaries": Json
            }[]
                           },
"handoff_request_detail":
{ Args: { "p_request_id": string }; Returns: {
              "can_answer": boolean,"can_confirm": boolean,"can_withdraw": boolean,"child_id": string,"child_name": string,"circle_name": string,"completed_at": string,"destination": string,"destination_summary": string,"driver_name": string,"ends_at": string,"family_name": string,"guardian_name": string,"handoff_version": number,"reply_deadline": string,"request_id": string,"ride_id": string,"ride_revision": number,"state": string,"timezone": string
            }[]
                           },
"handoff_settings":
{ Args: { "p_family_id": string }; Returns: {
              "adults": Json,"availability_version": number,"available": boolean,"circle_id": string,"circle_name": string
            }[]
                           },
"handoff_statuses":
{ Args: { "p_ride_ids": (string)[] }; Returns: {
              "arrangement": string,"can_request_external": boolean,"child_id": string,"enrollment_id": string,"handoff_version": number,"needs_replan": boolean,"pickup_blocked": boolean,"pickup_opens_at": string,"progress": string,"recipient_name": string,"request_id": string,"ride_id": string
            }[]
                           },
"invitation_preview":
{ Args: { "p_kind"?: string,"p_token"?: string }; Returns: {
              "expires_at": string,"inviter_name": string,"kind": string,"scope_name": string
            }[]
                           },
"invitation_preview_code":
{ Args: { "p_code": string }; Returns: {
              "expires_at": string,"inviter_name": string,"kind": string,"scope_name": string,"status": string
            }[]
                           },
"list_invitations":
{ Args: { "p_kind": string,"p_scope_id": string }; Returns: {
              "consumed_at": string,"created_at": string,"declined_at": string,"delivery_mode": string,"email": string,"expires_at": string,"id": string,"recipient_code_last4": string,"revoked_at": string
            }[]
                           },
"mark_notifications_read":
{ Args: { "p_keys"?: (string)[],"p_snapshot"?: string }; Returns: undefined
                           },
"mcp_approve_authorization":
{ Args: { "p_adult_confirmed"?: boolean,"p_circle_bindings": Json,"p_expires_in_days"?: number,"p_family_period_id": string,"p_request_token": string }; Returns: Json
                           },
"mcp_connections_overview":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"mcp_consent_context":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"mcp_create_auth_request":
{ Args: { "p_client_id": string,"p_code_challenge": string,"p_code_challenge_method": string,"p_redirect_uri": string,"p_resource": string,"p_scope": string,"p_state"?: string }; Returns: Json
                           },
"mcp_deny_authorization":
{ Args: { "p_request_token": string }; Returns: Json
                           },
"mcp_oauth_exchange_code":
{ Args: { "p_client_id": string,"p_code_digest": string,"p_code_verifier": string,"p_redirect_uri": string,"p_resource"?: string }; Returns: Json
                           },
"mcp_pending_authorization":
{ Args: { "p_request_token": string }; Returns: Json
                           },
"mcp_register_oauth_client":
{ Args: { "p_client_name": string,"p_grant_types"?: (string)[],"p_redirect_uris": (string)[],"p_response_types"?: (string)[],"p_scope"?: string,"p_token_endpoint_auth_method"?: string }; Returns: Json
                           },
"mcp_revoke_all_connections":
{ Args: { "p_reason"?: string }; Returns: Json
                           },
"mcp_revoke_connection":
{ Args: { "p_grant_id": string,"p_reason"?: string }; Returns: Json
                           },
"mcp_revoke_token_by_digest":
{ Args: { "p_reason"?: string,"p_token_digest": string }; Returns: Json
                           },
"mcp_runtime_status":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"mcp_schedule_for_token":
{ Args: { "p_expected_resource"?: string,"p_limit"?: number,"p_role"?: string,"p_token_digest": string,"p_window_days"?: number,"p_window_start"?: string }; Returns: Json
                           },
"mcp_validate_token_by_digest":
{ Args: { "p_expected_resource": string,"p_token_digest": string }; Returns: Json
                           },
"my_handoff_replans":
{ Args: { "p_after_id"?: string,"p_limit"?: number }; Returns: {
              "circle_id": string,"destination_summary": string,"direction": string,"ends_at": string,"pickup_summary": string,"revision": number,"ride_id": string,"starts_at": string,"timezone": string
            }[]
                           },
"my_handoff_tasks":
{ Args: { "p_after_id"?: string,"p_limit"?: number }; Returns: {
              "can_answer": boolean,"can_confirm": boolean,"can_withdraw": boolean,"child_id": string,"child_name": string,"circle_name": string,"completed_at": string,"destination": string,"destination_summary": string,"driver_name": string,"ends_at": string,"family_name": string,"guardian_name": string,"handoff_version": number,"reply_deadline": string,"request_id": string,"ride_id": string,"ride_revision": number,"state": string,"timezone": string
            }[]
                           },
"my_pending_invitations":
{ Args: Record<PropertyKey, never>; Returns: {
              "created_at": string,"expires_at": string,"id": string,"inviter_name": string,"kind": string,"scope_name": string
            }[]
                           },
"my_personal_code":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"notification_preferences":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"notification_summary":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"notifications":
{ Args: { "p_cursor"?: string,"p_limit"?: number,"p_section": string }; Returns: Json
                           },
"offer_to_drive":
{ Args: { "p_available_seats": number,"p_family_id": string,"p_id": string,"p_restraints": boolean,"p_revision": number,"p_ride_id": string,"p_vehicle_id": string,"p_vehicle_version": number }; Returns: string
                           },
"pending_account_invitations_page":
{ Args: { "p_cursor"?: string,"p_limit"?: number,"p_target_id"?: string }; Returns: Json
                           },
"pending_family_consents":
{ Args: Record<PropertyKey, never>; Returns: {
              "ride_id": string
            }[]
                           },
"pending_handoff_receipts":
{ Args: Record<PropertyKey, never>; Returns: {
              "ride_id": string
            }[]
                           },
"post_ride_checkin":
{ Args: { "p_note"?: string,"p_preset": string,"p_ride_id": string }; Returns: Json
                           },
"propose_driver":
{ Args: { "p_driver_family_id": string,"p_driver_id": string,"p_family_id": string,"p_id": string,"p_revision": number,"p_ride_id": string,"p_vehicle_id": string,"p_vehicle_version": number }; Returns: string
                           },
"push_devices":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"record_pickup":
{ Args: { "p_child_id": string,"p_request_id": string,"p_revision": number,"p_ride_id": string,"p_version": number }; Returns: string
                           },
"record_push_outcome":
{ Args: { "p_outcomes": Json }; Returns: number
                           },
"register_push_device":
{ Args: { "p_device_label": string,"p_expo_token"?: string,"p_platform": string,"p_transport": string,"p_web_auth"?: string,"p_web_endpoint"?: string,"p_web_p256dh"?: string }; Returns: Json
                           },
"remove_circle_family":
{ Args: { "p_circle_id": string,"p_family_id": string }; Returns: undefined
                           },
"remove_family_member":
{ Args: { "p_family_id": string,"p_user_id": string }; Returns: undefined
                           },
"remove_ride_stop":
{ Args: { "p_ride_id": string,"p_stop_id": string }; Returns: undefined
                           },
"reorder_ride_stops":
{ Args: { "p_kind": string,"p_ride_id": string,"p_stop_ids": (string)[] }; Returns: undefined
                           },
"report_arrival":
{ Args: { "p_child_id": string,"p_request_id": string,"p_revision": number,"p_ride_id": string,"p_version": number }; Returns: string
                           },
"request_handoff":
{ Args: { "p_adult_family_id": string,"p_adult_id": string,"p_child_id": string,"p_enrollment_id": string,"p_request_id": string,"p_revision": number,"p_ride_id": string,"p_version": number }; Returns: number
                           },
"request_replacement":
{ Args: { "p_deadline": string,"p_driver_family_id": string,"p_driver_id": string,"p_family_id": string,"p_id": string,"p_mode": string,"p_original_assignment_id": string,"p_original_assignment_revision": number,"p_revision": number,"p_ride_id": string,"p_vehicle_id": string,"p_vehicle_version": number }; Returns: string
                           },
"request_ride_vehicle_change":
{ Args: { "p_id": string,"p_proposal_id": string,"p_revision": number,"p_vehicle_id": string,"p_vehicle_version": number }; Returns: string
                           },
"respond_handoff":
{ Args: { "p_action": string,"p_command_id": string,"p_request_id": string,"p_version": number }; Returns: string
                           },
"respond_to_ride_invitation":
{ Args: { "p_accept": boolean,"p_child_ids": (string)[],"p_family_id": string,"p_revision": number,"p_ride_id": string }; Returns: number
                           },
"respond_to_series_invitations":
{ Args: { "p_accept": boolean,"p_child_ids": (string)[],"p_family_id": string,"p_ride_ids"?: (string)[],"p_series_id": string }; Returns: Json
                           },
"revoke_calendar_feed_token":
{ Args: Record<PropertyKey, never>; Returns: Json
                           },
"revoke_invitation":
{ Args: { "p_id": string }; Returns: undefined
                           },
"revoke_own_consent":
{ Args: { "p_child_ids": (string)[],"p_family_id": string,"p_id": string,"p_revision": number }; Returns: string
                           },
"revoke_push_device":
{ Args: { "p_device_id"?: string,"p_token"?: string }; Returns: Json
                           },
"ride_checkins":
{ Args: { "p_ride_id": string }; Returns: Json
                           },
"ride_map_snapshot":
{ Args: { "p_render"?: boolean,"p_ride_id": string }; Returns: Json
                           },
"ride_map_start":
{ Args: { "p_ride_id": string,"p_share_id": string }; Returns: undefined
                           },
"ride_map_stop":
{ Args: { "p_ride_id": string,"p_share_id": string }; Returns: undefined
                           },
"ride_map_update":
{ Args: { "p_accuracy": number,"p_latitude": number,"p_longitude": number,"p_observed_at": string,"p_ride_id": string,"p_share_id": string }; Returns: undefined
                           },
"ride_offer":
{ Args: { "p_id": string }; Returns: {
              "can_cancel": boolean,"cancelled_at": string,"circle_id": string,"destination_summary": string,"direction": string,"ends_at": string,"family_id": string,"id": string,"pickup_summary": string,"revision": number,"starts_at": string,"status": string,"timezone": string
            }[]
                           },
"ride_offers":
{ Args: { "p_from": string,"p_until": string }; Returns: {
              "can_cancel": boolean,"cancelled_at": string,"circle_id": string,"destination_summary": string,"direction": string,"ends_at": string,"family_id": string,"id": string,"pickup_summary": string,"revision": number,"starts_at": string,"status": string,"timezone": string
            }[]
                           },
"ride_reminder_delivered":
{ Args: { "p_delivered_at"?: string,"p_reminder_kind": string,"p_ride_id": string,"p_user_id": string }; Returns: boolean
                           },
"ride_reminder_release":
{ Args: { "p_reminder_kind": string,"p_ride_id": string,"p_user_id": string }; Returns: boolean
                           },
"ride_reminders_due":
{ Args: { "p_limit"?: number,"p_now"?: string }; Returns: {
              "claimed_at": string,"destination_summary": string,"lead_minutes": number,"pickup_summary": string,"reminder_kind": string,"ride_id": string,"starts_at": string,"timezone": string,"user_id": string
            }[]
                           },
"ride_series_detail":
{ Args: { "p_series_id": string }; Returns: Json
                           },
"ride_series_for_ride":
{ Args: { "p_ride_id": string }; Returns: {
              "series_id": string,"title": string
            }[]
                           },
"ride_stops_optimization_context":
{ Args: { "p_kind": string,"p_reserve"?: boolean,"p_ride_id": string }; Returns: Json
                           },
"ride_updates":
{ Args: { "p_limit"?: number,"p_since": string }; Returns: {
              "destination_summary": string,"kind": string,"occurred_at": string,"pickup_summary": string,"ride_id": string,"starts_at": string,"timezone": string,"who": string
            }[]
                           },
"rotate_calendar_feed_token":
{ Args: { "p_include_invited"?: boolean }; Returns: Json
                           },
"rotate_personal_code":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"save_account_details":
{ Args: { "p_display_name": string,"p_home_address"?: string,"p_phone"?: string }; Returns: {
              "display_name": string,"home_address": string,"phone": string
            }[]
                           },
"save_notification_preferences":
{ Args: { "p_reminders"?: Json,"p_settings": Json,"p_version": number }; Returns: Json
                           },
"save_own_child":
{ Args: { "p_display_name": string,"p_family_id": string,"p_id": string,"p_revision": number,"p_seat_requirement": string }; Returns: string
                           },
"save_ride_planning_preferences":
{ Args: { "p_preselect_original_families": boolean,"p_return_buffer_minutes": number }; Returns: undefined
                           },
"save_ride_stop":
{ Args: { "p_address": string,"p_child_id"?: string,"p_enable_multi_stop"?: boolean,"p_family_id": string,"p_kind": string,"p_label": string,"p_ride_id": string }; Returns: string
                           },
"save_route":
{ Args: { "p_destination": string,"p_destination_summary": string,"p_family_id": string,"p_id": string,"p_name": string,"p_pickup": string,"p_pickup_summary": string }; Returns: string
                           },
"save_vehicle":
{ Args: { "p_id": string,"p_label": string,"p_passenger_seats": number,"p_retire": boolean,"p_version": number }; Returns: string
                           },
"set_child_handoff_adult":
{ Args: { "p_adult_family_id": string,"p_adult_id": string,"p_approved": boolean,"p_child_id": string,"p_circle_id": string,"p_family_id": string,"p_impact"?: string,"p_version": number }; Returns: {
              "approved": boolean,"invalidated_rides": (string)[],"version": number
            }[]
                           },
"set_handoff_availability":
{ Args: { "p_available": boolean,"p_circle_id": string,"p_family_id": string,"p_impact"?: string,"p_version": number }; Returns: {
              "available": boolean,"version": number
            }[]
                           },
"set_mcp_kill_switch":
{ Args: { "p_active": boolean,"p_canonical_resource"?: string,"p_reason"?: string }; Returns: Json
                           },
"set_own_ride_riders":
{ Args: { "p_child_ids": (string)[],"p_family_id": string,"p_revision": number,"p_ride_id": string }; Returns: number
                           },
"set_ride_multi_stop":
{ Args: { "p_family_id": string,"p_multi_stop_dropoff": boolean,"p_multi_stop_pickup": boolean,"p_ride_id": string }; Returns: undefined
                           },
"trip_attention":
{ Args: { "p_after_id"?: string,"p_limit"?: number }; Returns: {
              "awaiting_count": number,"destination_summary": string,"is_driver": boolean,"missing_recipient_count": number,"pickup_summary": string,"ride_id": string,"started_at": string
            }[]
                           },
"update_calendar_feed_preferences":
{ Args: { "p_include_invited": boolean }; Returns: Json
                           },
"withdraw_driver":
{ Args: { "p_id": string,"p_revision": number }; Returns: string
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
