/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
    pgm.createTable('users', {
        id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
        email: { type: 'text', notNull: true, unique: true },
        timezone: { type: 'text', notNull: true, default: 'UTC' },
        ghost_after_days:{type:'integer', default:14,notNull:true},
        created_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },

    });
    pgm.createTable('oauth_credentials', {
        user_id: { type: 'uuid', primaryKey: true, references: '"users"', onDelete: 'CASCADE' },
        provider: { type: 'text', notNull: true },
        refresh_token_ciphertext: { type: 'text', notNull: true },
        nonce: { type: 'text', notNull: true },
        key_version: { type: 'text', notNull: true },
        granted_scopes: { type: 'text[]', notNull: true, },
        updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },
    });
    pgm.createTable('gmail_sync_state', {
        user_id: { type: 'uuid', primaryKey: true, references: '"users"', onDelete: 'CASCADE' },
        history_id: { type: 'text' },
        bootstrap_completed_at: { type: 'timestamptz' },
        last_success_at: { type: 'timestamptz' },
        sync_status: { type: 'text', default: 'not_started', notNull: true },
        updated_at: { type: 'timestamptz', default: pgm.func('current_timestamp'), notNull: true },
    });
    pgm.createTable('gmail_processed_messages', {
        id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
        user_id: { type: 'uuid', notNull: true, references: '"users"', onDelete: 'CASCADE' },
        source_email_id: { type: 'text', notNull: true },
        history_id_seen: { type: 'text' },
        status: { type: 'text', default: 'processing', notNull: true },
        attempt_count: { type: 'integer', default: 0, notNull: true },
        last_error_code: { type: 'text' },
        created_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },
        updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },
    });
    pgm.createIndex('gmail_processed_messages', ['user_id', 'source_email_id'], { unique: true });
    pgm.createTable('applications', {
        id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
        user_id: { type: 'uuid', notNull: true, references: '"users"', onDelete: 'CASCADE' },
        company_name: { type: 'text', notNull: true },
        role_title: { type: 'text', notNull: true },
        company_key: { type: 'text', notNull: true },
        current_stage: { type: 'text', notNull: true },
        last_event_at: { type: 'timestamptz' },
        created_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },
        updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },
        archived_at: { type: 'timestamptz' }
    });
    pgm.createIndex('applications', ['user_id', 'id'], { unique: true });
    pgm.createTable('application_events', {
        id: { type: 'uuid', primaryKey: true, default: pgm.func('gen_random_uuid()') },
        user_id: { type: 'uuid', notNull: true, references: '"users"', onDelete: 'CASCADE' },
        application_id: { type: 'uuid' },
        source_email_id: { type: 'text', notNull: true },
        source_thread_id: { type: 'text' },
        event_type: { type: 'text', notNull: true },
        email_received_at: { type: 'timestamptz', notNull: true },
        event_date: { type: 'timestamptz', notNull: true },
        extracted_company_name: { type: 'text' },
        extracted_role_title: { type: 'text' },
        deadline_at: { type: 'timestamptz' },
        deadline_timezone: { type: 'text' },
        deadline_timezone_source: { type: 'text' },
        confidence: { type: 'numeric', notNull: true },
        classifier_version: { type: 'text' },
        extractor_version: { type: 'text' },
        review_status: { type: 'text', notNull: true },
        review_reason: { type: 'text' },
        created_at: { type: 'timestamptz', notNull: true, default: pgm.func('current_timestamp') },

    },
        {
            constraints: {
                foreignKeys: [{
                    columns: ['user_id', 'source_email_id'],
                    references: '"gmail_processed_messages"(user_id,source_email_id)',
                },
                {
                    columns: ['user_id', 'application_id'],
                    references: '"applications"(user_id, id)',
                }],
            },
        },
    );
    pgm.createIndex('application_events', ['user_id', 'source_email_id'], { unique: true });

};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
    pgm.dropTable('application_events', {
        ifExists: true,
    })
    pgm.dropTable('applications', {
        ifExists: true,
    })
    pgm.dropTable('gmail_processed_messages', {
        ifExists: true,
    })
    pgm.dropTable('gmail_sync_state', {
        ifExists: true,
    })
    pgm.dropTable('oauth_credentials', {
        ifExists: true,
    })

    pgm.dropTable('users', {
        ifExists: true,
    })
};
