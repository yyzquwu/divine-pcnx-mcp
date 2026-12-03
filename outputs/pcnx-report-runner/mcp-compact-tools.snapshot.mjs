// 0.18.15: the compact MCP surface (tools/list name and inputSchema, sorted by name) exactly as registered by the 0.17.15 base
// (commit 50ccb21). mcp-compact-schema.test.mjs fails on any difference. Regenerate only with an approved surface change.
// Dec 3 2026 (DEFECT-SURFACE-03, approved): every object schema gained additionalProperties:false (unknown arguments are refused); nothing else changed.
export const compactToolsSnapshot = [
 {
  "name": "pcnx_authorization_review",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "pattern": "^\\d{1,64}$"
     }
    },
    "as_of": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "days_ahead": {
     "default": 30,
     "type": "integer",
     "minimum": 0,
     "maximum": 365
    },
    "snapshot_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "statuses": {
     "minItems": 1,
     "maxItems": 20,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "limit": {
     "default": 25,
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "patids",
    "as_of"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_billing_auth_probe",
  "inputSchema": {
   "type": "object",
   "properties": {
    "diagnose_netsmart_host": {
     "type": "boolean"
    },
    "diagnose_auth_surface": {
     "type": "boolean"
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_billing_export",
  "inputSchema": {
   "type": "object",
   "properties": {
    "report": {
     "type": "string",
     "enum": [
      "contract-performance-2023",
      "check-eft",
      "eob-summary"
     ]
    },
    "start_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
     "description": "YYYY-MM-DD; not in the future (Pacific)."
    },
    "end_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
     "description": "YYYY-MM-DD"
    },
    "wait_ms": {
     "description": "Default 8000, max 50000; exports often take longer, so poll pcnx_job.",
     "type": "integer",
     "minimum": 0,
     "maximum": 50000
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "required": [
    "report",
    "start_date",
    "end_date"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_changes",
  "inputSchema": {
   "type": "object",
   "properties": {
    "domains": {
     "minItems": 1,
     "maxItems": 8,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "admissions",
       "discharges",
       "authorizations",
       "services-closed",
       "services-submitted",
       "progress-notes",
       "financial-eligibility",
       "coverage"
      ]
     }
    },
    "since": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "start_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "allow_scope_difference": {
     "type": "boolean"
    },
    "pins": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {
      "type": "object",
      "properties": {
       "before": {
        "type": "string",
        "minLength": 1,
        "maxLength": 250
       },
       "after": {
        "type": "string",
        "minLength": 1,
        "maxLength": 250
       }
      },
      "required": [
       "before",
       "after"
      ],
      "additionalProperties": false
     }
    },
    "limit": {
     "default": 25,
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "compare_all_columns": {
     "type": "boolean"
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_connect",
  "inputSchema": {
   "type": "object",
   "properties": {
    "billing_recovery": {
     "type": "string",
     "enum": [
      "catalog_only_after_review",
      "enable"
     ]
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_discover_report",
  "inputSchema": {
   "type": "object",
   "properties": {
    "report": {
     "type": "string",
     "enum": [
      "medication-history",
      "diagnosis-history",
      "batch-status",
      "check-eft",
      "eob-summary",
      "eob-remittance",
      "provider-services-summary",
      "billing-by-procedure",
      "billing-by-license-loc",
      "contract-performance-2023",
      "contract-performance-2020",
      "cost-of-service-by-client",
      "services-denied"
     ]
    },
    "title": {
     "type": "string",
     "pattern": "^[A-Za-z0-9 _\\/&().+-]{3,80}$"
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_document_batch",
  "inputSchema": {
   "type": "object",
   "properties": {
    "snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "index_snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "document_ids": {
     "minItems": 1,
     "maxItems": 5,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_document_coverage",
  "inputSchema": {
   "type": "object",
   "properties": {
    "index_snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "expected_patid": {
     "type": "string",
     "pattern": "^\\d{1,12}$"
    },
    "indexes": {
     "minItems": 1,
     "maxItems": 25,
     "type": "array",
     "items": {
      "type": "object",
      "properties": {
       "index_snapshot_id": {
        "type": "string",
        "format": "uuid",
        "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
       },
       "expected_patid": {
        "type": "string",
        "pattern": "^\\d{1,12}$"
       }
      },
      "required": [
       "index_snapshot_id",
       "expected_patid"
      ],
      "additionalProperties": false
     }
    },
    "rows_per_index": {
     "type": "integer",
     "minimum": 0,
     "maximum": 10
    },
    "categories": {
     "minItems": 1,
     "maxItems": 8,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "Patient Information",
       "Admission/Intake",
       "CalOMS",
       "Financial Eligibility",
       "Clinical Documentation",
       "Discharge",
       "ROI",
       "Historical Forms"
      ]
     }
    },
    "document_types": {
     "minItems": 1,
     "maxItems": 30,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "states": {
     "minItems": 1,
     "maxItems": 7,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "unread",
       "ambiguous",
       "queued",
       "running",
       "waiting_sign_in",
       "failed",
       "preview_captured"
      ]
     }
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_document_detail",
  "inputSchema": {
   "type": "object",
   "properties": {
    "snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "index_snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "document_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "max_images": {
     "description": "Saved snapshot only; default 1.",
     "type": "integer",
     "minimum": 1,
     "maximum": 3
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_inquire_month",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,12}$"
    },
    "month": {
     "type": "string",
     "pattern": "^\\d{4}-(0[1-9]|1[0-2])$"
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "required": [
    "patid",
    "month"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_job",
  "inputSchema": {
   "type": "object",
   "properties": {
    "job_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "job_ids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "format": "uuid",
      "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
     }
    },
    "output": {
     "description": "Unset = job status.",
     "type": "string",
     "enum": [
      "rows",
      "file"
     ]
    },
    "wait_ms": {
     "description": "job_id only; default 0.",
     "type": "integer",
     "minimum": 0,
     "maximum": 50000
    },
    "limit": {
     "description": "output=rows; default 25.",
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "description": "output=rows only.",
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "fields": {
     "description": "Keep only these row keys (CSV column names).",
     "minItems": 1,
     "maxItems": 64,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_match",
  "inputSchema": {
   "type": "object",
   "properties": {
    "rows": {
     "minItems": 1,
     "maxItems": 200,
     "type": "array",
     "items": {
      "type": "object",
      "properties": {
       "ref": {
        "type": "string",
        "minLength": 1,
        "maxLength": 100
       },
       "patid": {
        "type": "string",
        "pattern": "^\\d{1,64}$"
       },
       "name": {
        "type": "string",
        "minLength": 1,
        "maxLength": 100
       },
       "last_name": {
        "type": "string",
        "minLength": 1,
        "maxLength": 100
       },
       "first_name": {
        "type": "string",
        "minLength": 1,
        "maxLength": 100
       },
       "dob": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
       }
      },
      "additionalProperties": false
     }
    },
    "snapshot_ids": {
     "type": "object",
     "propertyNames": {
      "type": "string"
     },
     "additionalProperties": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    }
   },
   "required": [
    "rows"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_activity",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "pattern": "^\\d{1,64}$"
     }
    },
    "as_of": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "domains": {
     "minItems": 1,
     "maxItems": 3,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "services-closed",
       "services-submitted",
       "progress-notes"
      ]
     }
    },
    "snapshot_ids": {
     "type": "object",
     "propertyNames": {
      "type": "string",
      "enum": [
       "services-closed",
       "services-submitted",
       "progress-notes"
      ]
     },
     "additionalProperties": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "limit": {
     "default": 25,
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "patids",
    "as_of"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_chart",
  "inputSchema": {
   "type": "object",
   "properties": {
    "parts": {
     "description": "One part (profile, documents = All Doc index, loc = ASAM LOC), or all three together (default; full manifest). No repeats; other subsets are rejected.",
     "minItems": 1,
     "maxItems": 3,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "profile",
       "documents",
       "loc"
      ]
     }
    },
    "snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,12}$"
    },
    "name": {
     "description": "Live: exact full name (may be ambiguous).",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "expected_name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "max_age_minutes": {
     "type": "integer",
     "minimum": 0,
     "maximum": 1440
    },
    "category": {
     "description": "documents only, saved snapshot only.",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "document_type": {
     "description": "documents only, saved snapshot only.",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "status": {
     "description": "documents only, saved snapshot only.",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "loc_episode": {
     "description": "LOC episode selector.",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "episode": {
     "description": "Alias of loc_episode.",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_cohort",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "pattern": "^\\d{1,64}$"
     }
    },
    "domains": {
     "minItems": 1,
     "maxItems": 10,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "admissions",
       "authorizations",
       "coverage",
       "financial-eligibility",
       "services-closed",
       "services-submitted",
       "discharges",
       "medications",
       "diagnoses",
       "progress-notes",
       "plan-reviews",
       "draft-documents"
      ]
     }
    },
    "snapshot_ids": {
     "type": "object",
     "propertyNames": {
      "type": "string",
      "enum": [
       "admissions",
       "authorizations",
       "coverage",
       "financial-eligibility",
       "services-closed",
       "services-submitted",
       "discharges",
       "medications",
       "diagnoses",
       "progress-notes",
       "plan-reviews",
       "draft-documents"
      ]
     },
     "additionalProperties": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "rows_per_domain": {
     "default": 2,
     "type": "integer",
     "minimum": 0,
     "maximum": 10
    }
   },
   "required": [
    "patids"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_data",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,64}$"
    },
    "domain": {
     "type": "string",
     "enum": [
      "admissions",
      "authorizations",
      "coverage",
      "financial-eligibility",
      "services-closed",
      "services-submitted",
      "discharges",
      "medications",
      "diagnoses",
      "progress-notes",
      "plan-reviews",
      "draft-documents"
     ]
    },
    "snapshot_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "source_row_numbers": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "integer",
      "minimum": 1,
      "maximum": 9007199254740991
     }
    },
    "limit": {
     "description": "Default 25.",
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "site": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "status": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "date_field": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "date_from": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "date_to": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "fields": {
     "description": "Keep only these row keys (CSV column names).",
     "minItems": 1,
     "maxItems": 64,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    }
   },
   "required": [
    "patid",
    "domain"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_ids",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,64}$"
    },
    "patids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "pattern": "^\\d{1,64}$"
     }
    },
    "domains": {
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "admissions",
       "authorizations",
       "coverage",
       "financial-eligibility",
       "services-closed",
       "services-submitted",
       "discharges",
       "medications",
       "diagnoses",
       "progress-notes",
       "plan-reviews",
       "draft-documents"
      ]
     }
    },
    "snapshot_ids": {
     "type": "object",
     "propertyNames": {
      "type": "string",
      "enum": [
       "admissions",
       "authorizations",
       "coverage",
       "financial-eligibility",
       "services-closed",
       "services-submitted",
       "discharges",
       "medications",
       "diagnoses",
       "progress-notes",
       "plan-reviews",
       "draft-documents"
      ]
     },
     "additionalProperties": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_overview",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,64}$"
    },
    "domains": {
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "admissions",
       "authorizations",
       "coverage",
       "financial-eligibility",
       "services-closed",
       "services-submitted",
       "discharges",
       "medications",
       "diagnoses",
       "progress-notes",
       "plan-reviews",
       "draft-documents"
      ]
     }
    },
    "snapshot_ids": {
     "type": "object",
     "propertyNames": {
      "type": "string",
      "enum": [
       "admissions",
       "authorizations",
       "coverage",
       "financial-eligibility",
       "services-closed",
       "services-submitted",
       "discharges",
       "medications",
       "diagnoses",
       "progress-notes",
       "plan-reviews",
       "draft-documents"
      ]
     },
     "additionalProperties": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "limit": {
     "default": 3,
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    }
   },
   "required": [
    "patid"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_patient_search",
  "inputSchema": {
   "type": "object",
   "properties": {
    "query": {
     "description": "Live search only.",
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "limit": {
     "description": "Saved snapshot pages; default 25.",
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_printout",
  "inputSchema": {
   "type": "object",
   "properties": {
    "snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,12}$"
    },
    "expected_name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "kind": {
     "type": "string",
     "enum": [
      "progress-note",
      "medications"
     ]
    },
    "start_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "end_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_query",
  "inputSchema": {
   "type": "object",
   "properties": {
    "domain": {
     "type": "string",
     "enum": [
      "census",
      "authorizations",
      "eligibility",
      "financial_eligibility",
      "medications",
      "diagnoses",
      "plan_reviews",
      "draft_documents"
     ]
    },
    "snapshot_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "patid": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "status": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "site": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "level_of_care": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "end_from": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "end_to": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "date_from": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "date_to": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "route": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "form_status": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "code": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "record_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "date_field": {
     "description": "medications: review|start|end_date; diagnoses: diagnosis|entry|submission|resolved_date.",
     "type": "string",
     "enum": [
      "review_date",
      "start_date",
      "end_date",
      "diagnosis_date",
      "entry_date",
      "submission_date",
      "resolved_date"
     ]
    },
    "limit": {
     "description": "Default 25, max 500.",
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "fields": {
     "description": "Keep only these row keys (CSV column names).",
     "minItems": 1,
     "maxItems": 64,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    }
   },
   "required": [
    "domain"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_report",
  "inputSchema": {
   "type": "object",
   "properties": {
    "mode": {
     "description": "Default auto.",
     "type": "string",
     "enum": [
      "auto",
      "refresh",
      "live"
     ]
    },
    "report": {
     "type": "string",
     "enum": [
      "census",
      "authorization-status",
      "progress-note-status",
      "provider-services-closed",
      "provider-services-submitted",
      "discharge-reason",
      "county-aid-code",
      "financial-eligibility-change",
      "medication-history",
      "diagnosis-history",
      "problem-list-reminder",
      "documents-in-draft"
     ],
     "description": "Exact report name; see pcnx_reports."
    },
    "start_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
     "description": "YYYY-MM-DD"
    },
    "end_date": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
     "description": "YYYY-MM-DD"
    },
    "programs": {
     "description": "Exact program names; default [\"ALL\"].",
     "minItems": 1,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "date_basis": {
     "type": "string",
     "enum": [
      "authorization-end",
      "authorization-start",
      "authorization-entry",
      "diagnosis-entry",
      "diagnosis-date",
      "next-review",
      "next-update"
     ]
    },
    "max_age_minutes": {
     "description": "auto/refresh; default 60; 0 forces fresh.",
     "type": "integer",
     "minimum": 0,
     "maximum": 1440
    },
    "wait_ms": {
     "description": "auto/live; default 8000, max 50000.",
     "type": "integer",
     "minimum": 0,
     "maximum": 50000
    },
    "priority": {
     "description": "refresh only.",
     "type": "string",
     "enum": [
      "interactive",
      "operational",
      "backfill"
     ]
    },
    "limit": {
     "description": "Rows per page, default 25, max 500. auto/live only.",
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "description": "auto only; default 0.",
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "fields": {
     "description": "Keep only these row keys (CSV column names).",
     "minItems": 1,
     "maxItems": 64,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "required": [
    "report",
    "start_date",
    "end_date"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_reports",
  "inputSchema": {
   "type": "object",
   "properties": {},
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_sage_client_lookup",
  "inputSchema": {
   "type": "object",
   "properties": {
    "last_name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "first_name": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "dob": {
     "description": "Exact referral DOB, YYYY-MM-DD. Missing DOB never yields a verified match.",
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "snapshot_id": {
     "type": "string",
     "format": "uuid",
     "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$"
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "requested_by": {
     "description": "Usage label only.",
     "type": "string",
     "maxLength": 200
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_snapshot_changes",
  "inputSchema": {
   "type": "object",
   "properties": {
    "domain": {
     "type": "string",
     "enum": [
      "admissions",
      "authorizations",
      "coverage",
      "financial-eligibility",
      "services-closed",
      "services-submitted",
      "discharges",
      "medications",
      "diagnoses",
      "progress-notes",
      "plan-reviews",
      "draft-documents"
     ]
    },
    "before_snapshot_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "after_snapshot_id": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "fields": {
     "minItems": 1,
     "maxItems": 64,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "patids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "pattern": "^\\d{1,64}$"
     }
    },
    "allow_scope_difference": {
     "type": "boolean"
    },
    "limit": {
     "default": 25,
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    }
   },
   "required": [
    "domain",
    "before_snapshot_id",
    "after_snapshot_id"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_snapshots",
  "inputSchema": {
   "type": "object",
   "properties": {
    "patid": {
     "type": "string",
     "pattern": "^\\d{1,12}$"
    },
    "patids": {
     "minItems": 1,
     "maxItems": 50,
     "type": "array",
     "items": {
      "type": "string",
      "pattern": "^\\d{1,12}$"
     }
    },
    "action": {
     "type": "string",
     "enum": [
      "index",
      "printout",
      "profile",
      "document",
      "documents",
      "loc",
      "discover",
      "chart"
     ]
    },
    "actions": {
     "minItems": 1,
     "maxItems": 8,
     "type": "array",
     "items": {
      "type": "string",
      "enum": [
       "index",
       "printout",
       "profile",
       "document",
       "documents",
       "loc",
       "discover",
       "chart"
      ]
     }
    },
    "snapshots_per_action": {
     "type": "integer",
     "minimum": 1,
     "maximum": 3
    },
    "compact": {
     "description": "Replace repeated coverage values with coverage_ref pointers.",
     "type": "boolean"
    },
    "max_age_minutes": {
     "type": "integer",
     "minimum": 0,
     "maximum": 1440
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_source_set",
  "inputSchema": {
   "type": "object",
   "properties": {
    "requests": {
     "minItems": 1,
     "maxItems": 100,
     "type": "array",
     "items": {
      "type": "object",
      "properties": {
       "report": {
        "type": "string",
        "enum": [
         "census",
         "authorization-status",
         "progress-note-status",
         "provider-services-closed",
         "provider-services-submitted",
         "discharge-reason",
         "county-aid-code",
         "financial-eligibility-change",
         "medication-history",
         "diagnosis-history",
         "problem-list-reminder",
         "documents-in-draft"
        ],
        "description": "Exact report name; see pcnx_reports."
       },
       "start_date": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "YYYY-MM-DD"
       },
       "end_date": {
        "type": "string",
        "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
        "description": "YYYY-MM-DD"
       },
       "programs": {
        "description": "Exact program names; default [\"ALL\"].",
        "minItems": 1,
        "type": "array",
        "items": {
         "type": "string",
         "minLength": 1,
         "maxLength": 250
        }
       },
       "date_basis": {
        "type": "string",
        "enum": [
         "authorization-end",
         "authorization-start",
         "authorization-entry",
         "diagnosis-entry",
         "diagnosis-date",
         "next-review",
         "next-update"
        ]
       }
      },
      "required": [
       "report",
       "start_date",
       "end_date"
      ],
      "additionalProperties": false
     }
    },
    "max_age_minutes": {
     "description": "Default 60.",
     "type": "integer",
     "minimum": 0,
     "maximum": 1440
    },
    "readiness": {
     "description": "true = per-report readiness (max 10 requests).",
     "type": "boolean"
    }
   },
   "required": [
    "requests"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_status",
  "inputSchema": {
   "type": "object",
   "properties": {},
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_usage",
  "inputSchema": {
   "type": "object",
   "properties": {
    "from": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "to": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "long_running_minutes": {
     "type": "integer",
     "minimum": 1,
     "maximum": 600
    },
    "top_windows": {
     "type": "integer",
     "minimum": 1,
     "maximum": 50
    },
    "include_freshness": {
     "type": "boolean"
    }
   },
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_workflow",
  "inputSchema": {
   "type": "object",
   "properties": {
    "action": {
     "type": "string",
     "enum": [
      "start",
      "resume",
      "read"
     ]
    },
    "parameters": {
     "type": "object",
     "properties": {
      "workflow": {
       "type": "string",
       "enum": [
        "daily-counselor",
        "rbh",
        "productivity",
        "mat",
        "billing-review",
        "monthly",
        "quarterly"
       ]
      },
      "as_of": {
       "type": "string",
       "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
      },
      "period": {
       "type": "object",
       "properties": {
        "start": {
         "type": "string",
         "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
        },
        "end": {
         "type": "string",
         "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
        }
       },
       "required": [
        "start",
        "end"
       ],
       "additionalProperties": false
      },
      "scope": {
       "type": "object",
       "properties": {
        "programs": {
         "minItems": 1,
         "type": "array",
         "items": {
          "type": "string",
          "minLength": 1,
          "maxLength": 250
         }
        }
       },
       "required": [
        "programs"
       ],
       "additionalProperties": false
      },
      "patids": {
       "maxItems": 10000,
       "type": "array",
       "items": {
        "type": "string",
        "pattern": "^\\d{1,12}$"
       }
      },
      "max_age_minutes": {
       "type": "integer",
       "minimum": 0,
       "maximum": 43200
      },
      "require_archive": {
       "type": "boolean"
      },
      "full_reconciliation": {
       "type": "boolean"
      },
      "windows": {
       "minItems": 1,
       "maxItems": 500,
       "type": "array",
       "items": {
        "type": "object",
        "properties": {
         "source": {
          "type": "string",
          "enum": [
           "pcnx",
           "monday"
          ]
         },
         "report": {
          "type": "string",
          "minLength": 1,
          "maxLength": 250
         },
         "filters": {
          "type": "object",
          "propertyNames": {
           "type": "string"
          },
          "additionalProperties": {}
         },
         "date_basis": {
          "type": "string",
          "minLength": 1,
          "maxLength": 250
         },
         "snapshot_id": {
          "type": "string",
          "minLength": 1,
          "maxLength": 250
         }
        },
        "required": [
         "report",
         "filters"
        ],
        "additionalProperties": false
       }
      }
     },
     "required": [
      "workflow",
      "as_of",
      "period"
     ],
     "additionalProperties": false
    },
    "run_id": {
     "type": "string",
     "pattern": "^\\d{1,20}$"
    },
    "key": {
     "type": "string",
     "minLength": 1,
     "maxLength": 120
    },
    "limit": {
     "type": "integer",
     "minimum": 1,
     "maximum": 100
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "acknowledge_scope": {
     "type": "boolean"
    }
   },
   "required": [
    "action"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_workflow_status",
  "inputSchema": {
   "type": "object",
   "properties": {},
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 },
 {
  "name": "pcnx_worklist",
  "inputSchema": {
   "type": "object",
   "properties": {
    "list": {
     "type": "string",
     "enum": [
      "authorizations-ending",
      "no-recent-service",
      "plans-due",
      "drafts-aging"
     ]
    },
    "as_of": {
     "type": "string",
     "pattern": "^\\d{4}-\\d{2}-\\d{2}$"
    },
    "days": {
     "type": "integer",
     "minimum": 0,
     "maximum": 365
    },
    "site": {
     "type": "string",
     "minLength": 1,
     "maxLength": 250
    },
    "statuses": {
     "minItems": 1,
     "maxItems": 20,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "pins": {
     "minItems": 1,
     "maxItems": 30,
     "type": "array",
     "items": {
      "type": "string",
      "minLength": 1,
      "maxLength": 250
     }
    },
    "limit": {
     "default": 25,
     "type": "integer",
     "minimum": 1,
     "maximum": 500
    },
    "offset": {
     "type": "integer",
     "minimum": 0,
     "maximum": 9007199254740991
    },
    "rules": {
     "type": "boolean"
    }
   },
   "required": [
    "list",
    "as_of"
   ],
   "$schema": "http://json-schema.org/draft-07/schema#",
   "additionalProperties": false
  }
 }
];
