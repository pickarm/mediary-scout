package migratev1

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// -----------------------------------------------------------------------------
// 18 张 library_* 表无损迁移
// -----------------------------------------------------------------------------

func (m *migrator) migrateLibraryTables(ctx context.Context) error {
	steps := []func(context.Context) error{
		m.migrateLibraryScanConfigs,
		m.migrateLibraryScanTasks,
		m.migrateLibraryScanDirectories,
		m.migrateLibraryScanFiles,
		m.migrateLibraryScanTaskFiles,
		m.migrateLibraryScanFailures,
		m.migrateLibraryIdentificationJobs,
		m.migrateLibraryScanIdentifications,
		m.migrateLibraryDirectoryBindings,
		m.migrateLibraryFileBindings,
		m.migrateLibraryOrganizationPlans,
		m.migrateLibraryOrganizationOperations,
		m.migrateLibraryPreparationJobs,
		m.migrateLibraryAutoOrgTasks,
		m.migrateLibraryAutoOrgItems,
		m.migrateLibraryNamingDirs,
		m.migrateLibraryNamingFiles,
		m.migrateLibraryOrganizedIndex,
	}
	for _, fn := range steps {
		if err := fn(ctx); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) normalizeDriveOrKeep(raw string) string {
	if mapped, ok := m.resolveDrive(raw); ok {
		return mapped
	}
	return raw
}

func (m *migrator) migrateLibraryScanConfigs(ctx context.Context) error {
	if !m.hasTable("library_scan_configs") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, config_id, configuration::text, updated_at::text
		FROM public.library_scan_configs
	`)
	if err != nil {
		return err
	}
	type row struct{ acctID, storageID, configID, cfg, updatedAt string }
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.configID, &r.cfg, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		var cfg any = json.RawMessage("{}")
		if json.Valid([]byte(r.cfg)) {
			cfg = json.RawMessage(r.cfg)
		}
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID),
			"rawStorageId":       r.storageID,
			"configId":           r.configID,
			"configuration":      cfg,
			"updatedAt":          r.updatedAt,
		})
		if err := m.putKV(ctx, "library_scan_config", r.acctID, r.storageID+":"+r.configID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryScanTasks(ctx context.Context) error {
	if !m.hasTable("library_scan_tasks") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, config_id, status, lease_id, lease_expires_at::text,
		       directories_done, files_discovered, directories_discovered, created_at::text, updated_at::text
		FROM public.library_scan_tasks
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, configID, status, createdAt, updatedAt string
		leaseID, leaseExp                                                 *string
		dirsDone, filesDisc, dirsDisc                                     int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.configID, &r.status, &r.leaseID, &r.leaseExp,
			&r.dirsDone, &r.filesDisc, &r.dirsDisc, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		id := deterministicID("lscan", r.acctID, r.storageID, r.taskID)
		driveID := m.normalizeDriveOrKeep(r.storageID)
		progress := mustMarshalJSON(map[string]any{
			"directoriesDone":       r.dirsDone,
			"filesDiscovered":       r.filesDisc,
			"directoriesDiscovered": r.dirsDisc,
		})
		payload := mustMarshalJSON(map[string]any{
			"taskId": r.taskID, "configId": r.configID, "connectedStorageId": driveID, "rawStorageId": r.storageID,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, kind, status, progress, payload, lease_id, lease_expires_at, started_at, updated_at
			)
			VALUES ($1, $2, $3, 'library_scan', $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10)
			ON CONFLICT (id)
			DO UPDATE SET
				status = EXCLUDED.status,
				progress = EXCLUDED.progress,
				payload = EXCLUDED.payload,
				lease_id = EXCLUDED.lease_id,
				lease_expires_at = EXCLUDED.lease_expires_at,
				updated_at = EXCLUDED.updated_at
		`, id, r.acctID, nilIfEmpty(driveID), r.status, progress, payload, r.leaseID, parseTimePtr(r.leaseExp),
			parseTimeOrNow(r.createdAt, m.now), parseTimeOrNow(r.updatedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryScanDirectories(ctx context.Context) error {
	if !m.hasTable("library_scan_directories") {
		return nil
	}
	m.markTableImported()

	cursorCol := `NULL::text`
	if m.hasCol("library_scan_directories", "next_cursor") {
		cursorCol = `next_cursor`
	}
	q := fmt.Sprintf(`
		SELECT account_id, connected_storage_id, task_id, directory_id, parent_directory_id, path, next_page, %s, status
		FROM public.library_scan_directories
	`, cursorCol)
	rows, err := m.tx.Query(ctx, q)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, dirID, path, status string
		parentDirID, nextCursor                        *string
		nextPage                                       int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.dirID, &r.parentDirID, &r.path, &r.nextPage, &r.nextCursor, &r.status); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "taskId": r.taskID,
			"directoryId": r.dirID, "parentDirectoryId": r.parentDirID, "path": r.path,
			"nextPage": r.nextPage, "nextCursor": r.nextCursor, "status": r.status,
		})
		if err := m.putKV(ctx, "library_scan_dir", r.acctID, r.storageID+":"+r.taskID+":"+r.dirID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryScanFiles(ctx context.Context) error {
	if !m.hasTable("library_scan_files") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, file_id, parent_directory_id, name, is_directory, size_bytes, path, modified_at::text
		FROM public.library_scan_files
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, fileID, parentID, name, path string
		isDir                                           bool
		sizeBytes                                       *int64
		modifiedAt                                      *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.fileID, &r.parentID, &r.name, &r.isDir, &r.sizeBytes, &r.path, &r.modifiedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		id := deterministicID("file", r.acctID, driveID, r.fileID)
		var size int64
		if r.sizeBytes != nil {
			size = *r.sizeBytes
		}
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.files (
				id, account_id, drive_id, file_id, parent_id, path, name, is_dir, size_bytes, modified_at, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
			ON CONFLICT (account_id, drive_id, file_id)
			DO UPDATE SET
				parent_id = EXCLUDED.parent_id,
				path = EXCLUDED.path,
				name = EXCLUDED.name,
				is_dir = EXCLUDED.is_dir,
				size_bytes = EXCLUDED.size_bytes,
				modified_at = EXCLUDED.modified_at,
				updated_at = now()
		`, id, r.acctID, driveID, r.fileID, r.parentID, r.path, r.name, r.isDir, size, parseTimePtr(r.modifiedAt))
		if err != nil {
			return err
		}
		m.addCount("files", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryScanTaskFiles(ctx context.Context) error {
	if !m.hasTable("library_scan_task_files") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, file_id, parent_directory_id, name, is_directory, size_bytes, path, modified_at::text
		FROM public.library_scan_task_files
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, fileID, parentID, name, path string
		isDir                                                   bool
		sizeBytes                                               *int64
		modifiedAt                                              *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.fileID, &r.parentID, &r.name, &r.isDir, &r.sizeBytes, &r.path, &r.modifiedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "taskId": r.taskID, "fileId": r.fileID,
			"parentDirectoryId": r.parentID, "name": r.name, "isDirectory": r.isDir,
			"sizeBytes": r.sizeBytes, "path": r.path, "modifiedAt": r.modifiedAt,
		})
		if err := m.putKV(ctx, "library_scan_task_file", r.acctID, r.storageID+":"+r.taskID+":"+r.fileID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryScanFailures(ctx context.Context) error {
	if !m.hasTable("library_scan_failures") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, sequence, directory_id, page, message, created_at::text, resolved_at::text
		FROM public.library_scan_failures
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, dirID, message, createdAt string
		seq                                                  int64
		page                                                 int
		resolvedAt                                           *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.seq, &r.dirID, &r.page, &r.message, &r.createdAt, &r.resolvedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		id := deterministicID("sfail", r.acctID, r.storageID, r.taskID, fmt.Sprintf("%d", r.seq))
		jobID := deterministicID("lscan", r.acctID, r.storageID, r.taskID)
		payload := mustMarshalJSON(map[string]any{
			"taskId": r.taskID, "sequence": r.seq, "directoryId": r.dirID, "page": r.page, "resolvedAt": r.resolvedAt,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.events (
				id, account_id, drive_id, job_id, category, kind, level, read, title, message, payload, created_at
			)
			VALUES ($1, $2, $3, $4, 'scan_failure', 'scan_failure', 'warn', $5, $6, $7, $8::jsonb, $9)
			ON CONFLICT (id)
			DO UPDATE SET read = EXCLUDED.read, message = EXCLUDED.message, payload = EXCLUDED.payload
		`, id, r.acctID, nilIfEmpty(driveID), jobID, r.resolvedAt != nil,
			fmt.Sprintf("目录 %s 第 %d 页扫描失败", r.dirID, r.page), r.message, payload, parseTimeOrNow(r.createdAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("events", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryIdentificationJobs(ctx context.Context) error {
	if !m.hasTable("library_identification_jobs") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, status, lease_id, lease_expires_at::text,
		       after_file_id, attempts, last_error, created_at::text, updated_at::text
		FROM public.library_identification_jobs
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, status, createdAt, updatedAt string
		leaseID, leaseExp, afterFileID, lastErr                 *string
		attempts                                                int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.status, &r.leaseID, &r.leaseExp,
			&r.afterFileID, &r.attempts, &r.lastErr, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		id := deterministicID("lident", r.acctID, r.storageID, r.taskID)
		driveID := m.normalizeDriveOrKeep(r.storageID)
		payload := mustMarshalJSON(map[string]any{
			"taskId": r.taskID, "connectedStorageId": driveID, "rawStorageId": r.storageID,
			"afterFileId": r.afterFileID, "lastError": r.lastErr,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, kind, status, payload, attempts, lease_id, lease_expires_at, started_at, updated_at
			)
			VALUES ($1, $2, $3, 'library_identify', $4, $5::jsonb, $6, $7, $8, $9, $10)
			ON CONFLICT (id)
			DO UPDATE SET
				status = EXCLUDED.status,
				payload = EXCLUDED.payload,
				attempts = EXCLUDED.attempts,
				lease_id = EXCLUDED.lease_id,
				lease_expires_at = EXCLUDED.lease_expires_at,
				updated_at = EXCLUDED.updated_at
		`, id, r.acctID, nilIfEmpty(driveID), r.status, payload, r.attempts, r.leaseID, parseTimePtr(r.leaseExp),
			parseTimeOrNow(r.createdAt, m.now), parseTimeOrNow(r.updatedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryScanIdentifications(ctx context.Context) error {
	if !m.hasTable("library_scan_identifications") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, file_id, status, reason, evidence::text, candidates::text,
		       media_type, tmdb_id, season_number, episode_codes::text, import_status, manual, updated_at::text
		FROM public.library_scan_identifications
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, fileID, status, reason, evidence, candidates, epCodes, importStatus, updatedAt string
		mediaType                                                                                                 *string
		tmdbID, seasonNumber                                                                                      *int
		manual                                                                                                    bool
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.fileID, &r.status, &r.reason, &r.evidence, &r.candidates,
			&r.mediaType, &r.tmdbID, &r.seasonNumber, &r.epCodes, &r.importStatus, &r.manual, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "taskId": r.taskID, "fileId": r.fileID,
			"status": r.status, "reason": r.reason, "evidence": jsonOrDefault(r.evidence, "[]"),
			"candidates": jsonOrDefault(r.candidates, "[]"), "mediaType": r.mediaType,
			"tmdbId": r.tmdbID, "seasonNumber": r.seasonNumber,
			"episodeCodes": jsonOrDefault(r.epCodes, "[]"), "importStatus": r.importStatus,
			"manual": r.manual, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "library_identification", r.acctID, r.storageID+":"+r.taskID+":"+r.fileID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryDirectoryBindings(ctx context.Context) error {
	if !m.hasTable("library_directory_bindings") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, directory_id, parent_directory_id, media_title_id,
		       tracked_season_id, media_type, tmdb_id, season_number, exclusive, bound_at::text
		FROM public.library_directory_bindings
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, dirID, titleID, seasonID, mediaType, boundAt string
		parentDirID                                                     *string
		tmdbID, seasonNumber                                            int
		exclusive                                                       bool
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.dirID, &r.parentDirID, &r.titleID, &r.seasonID,
			&r.mediaType, &r.tmdbID, &r.seasonNumber, &r.exclusive, &r.boundAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		workID := m.seasonToWork[r.seasonID+"\x00"+driveID]
		if workID == "" {
			workID = m.seasonOnlyToWork[r.seasonID]
		}
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": driveID, "directoryId": r.dirID, "parentDirectoryId": r.parentDirID,
			"mediaTitleId": r.titleID, "trackedSeasonId": r.seasonID, "workId": workID,
			"mediaType": r.mediaType, "tmdbId": r.tmdbID, "seasonNumber": r.seasonNumber,
			"exclusive": r.exclusive, "boundAt": r.boundAt,
		})
		k := r.storageID + ":" + r.dirID + ":" + r.titleID + ":" + r.seasonID
		if err := m.putKV(ctx, "library_dir_binding", r.acctID, k, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryFileBindings(ctx context.Context) error {
	if !m.hasTable("library_file_bindings") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, file_id, parent_directory_id, media_title_id,
		       tracked_season_id, media_type, tmdb_id, episode_codes::text, size_bytes, quality, bound_at::text
		FROM public.library_file_bindings
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, fileID, parentDirID, titleID, seasonID, mediaType, epCodes, boundAt string
		tmdbID                                                                                 int
		sizeBytes                                                                              *int64
		quality                                                                                *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.fileID, &r.parentDirID, &r.titleID, &r.seasonID,
			&r.mediaType, &r.tmdbID, &r.epCodes, &r.sizeBytes, &r.quality, &r.boundAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		id := deterministicID("file", r.acctID, driveID, r.fileID)
		workID := m.seasonToWork[r.seasonID+"\x00"+driveID]
		if workID == "" {
			workID = m.seasonOnlyToWork[r.seasonID]
		}
		epSlice := parseStringSlice(r.epCodes)
		var size int64
		if r.sizeBytes != nil {
			size = *r.sizeBytes
		}
		extra := mustMarshalJSON(map[string]any{
			"fileBinding": map[string]any{
				"mediaTitleId": r.titleID, "trackedSeasonId": r.seasonID, "boundAt": r.boundAt,
			},
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.files (
				id, account_id, drive_id, file_id, parent_id, name, is_dir, size_bytes,
				work_id, tmdb_id, media_type, episode_codes, quality, extra, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $4, false, $6, $7, $8, $9, $10, $11, $12::jsonb, now())
			ON CONFLICT (account_id, drive_id, file_id)
			DO UPDATE SET
				parent_id = COALESCE(NULLIF(xunying_v2.files.parent_id, ''), EXCLUDED.parent_id),
				size_bytes = CASE WHEN xunying_v2.files.size_bytes = 0 THEN EXCLUDED.size_bytes ELSE xunying_v2.files.size_bytes END,
				work_id = EXCLUDED.work_id,
				tmdb_id = EXCLUDED.tmdb_id,
				media_type = EXCLUDED.media_type,
				episode_codes = EXCLUDED.episode_codes,
				quality = EXCLUDED.quality,
				extra = COALESCE(xunying_v2.files.extra, '{}'::jsonb) || EXCLUDED.extra,
				updated_at = now()
		`, id, r.acctID, driveID, r.fileID, r.parentDirID, size, nilIfEmpty(workID), r.tmdbID, r.mediaType, epSlice, r.quality, extra)
		if err != nil {
			return err
		}
		m.addCount("files", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryOrganizationPlans(ctx context.Context) error {
	if !m.hasTable("library_organization_plans") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, operation_key, source_root_ids::text, target_root_ids::text,
		       target_roots_by_media_type::text, status, skipped_files::text, lease_id, lease_expires_at::text,
		       execute_requested, created_at::text, updated_at::text
		FROM public.library_organization_plans
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, opKey, srcRoots, dstRoots, dstByType, status, skipped, createdAt, updatedAt string
		leaseID, leaseExp                                                                                      *string
		execReq                                                                                                bool
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.opKey, &r.srcRoots, &r.dstRoots,
			&r.dstByType, &r.status, &r.skipped, &r.leaseID, &r.leaseExp, &r.execReq, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		id := deterministicID("lorg", r.acctID, r.storageID, r.taskID, r.opKey)
		driveID := m.normalizeDriveOrKeep(r.storageID)
		payload := mustMarshalJSON(map[string]any{
			"taskId": r.taskID, "operationKey": r.opKey, "connectedStorageId": driveID,
			"sourceRootIds": jsonOrDefault(r.srcRoots, "[]"), "targetRootIds": jsonOrDefault(r.dstRoots, "[]"),
			"targetRootsByMediaType": jsonOrDefault(r.dstByType, "{}"), "skippedFiles": jsonOrDefault(r.skipped, "[]"),
			"executeRequested": r.execReq,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, kind, status, payload, lease_id, lease_expires_at, started_at, updated_at
			)
			VALUES ($1, $2, $3, 'library_organize', $4, $5::jsonb, $6, $7, $8, $9)
			ON CONFLICT (id)
			DO UPDATE SET
				status = EXCLUDED.status,
				payload = EXCLUDED.payload,
				lease_id = EXCLUDED.lease_id,
				lease_expires_at = EXCLUDED.lease_expires_at,
				updated_at = EXCLUDED.updated_at
		`, id, r.acctID, nilIfEmpty(driveID), r.status, payload, r.leaseID, parseTimePtr(r.leaseExp),
			parseTimeOrNow(r.createdAt, m.now), parseTimeOrNow(r.updatedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryOrganizationOperations(ctx context.Context) error {
	if !m.hasTable("library_organization_operations") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, operation_key, operation_id, file_id,
		       original_parent_id, original_name, target_root_id, target_relative_path, target_parent_id,
		       target_name, identity::text, paired_file_id, paired_video_target_path, status, error, updated_at::text
		FROM public.library_organization_operations
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, opKey, opID, fileID, origParent, origName, dstRoot, dstRel, dstName, status, updatedAt string
		dstParent, identity, pairedFileID, pairedVideoPath, errMsg                                                        *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.opKey, &r.opID, &r.fileID,
			&r.origParent, &r.origName, &r.dstRoot, &r.dstRel, &r.dstParent, &r.dstName,
			&r.identity, &r.pairedFileID, &r.pairedVideoPath, &r.status, &r.errMsg, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		var idJSON any
		if r.identity != nil && json.Valid([]byte(*r.identity)) {
			idJSON = json.RawMessage(*r.identity)
		}
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "taskId": r.taskID, "operationKey": r.opKey,
			"operationId": r.opID, "fileId": r.fileID, "originalParentId": r.origParent, "originalName": r.origName,
			"targetRootId": r.dstRoot, "targetRelativePath": r.dstRel, "targetParentId": r.dstParent,
			"targetName": r.dstName, "identity": idJSON, "pairedFileId": r.pairedFileID,
			"pairedVideoTargetPath": r.pairedVideoPath, "status": r.status, "error": r.errMsg, "updatedAt": r.updatedAt,
		})
		k := r.storageID + ":" + r.taskID + ":" + r.opKey + ":" + r.opID
		if err := m.putKV(ctx, "library_org_op", r.acctID, k, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryPreparationJobs(ctx context.Context) error {
	if !m.hasTable("library_preparation_jobs") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, workflow_run_id, media_type, tmdb_id, descriptor::text,
		       search_config_fingerprint, status, attempts, lease_id, lease_expires_at::text,
		       created_at::text, updated_at::text, expires_at::text, result::text, error_code
		FROM public.library_preparation_jobs
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, runID, mediaType, desc, fp, status, createdAt, updatedAt, expiresAt string
		tmdbID, attempts                                                                       int
		leaseID, leaseExp, result, errCode                                                     *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.runID, &r.mediaType, &r.tmdbID, &r.desc, &r.fp,
			&r.status, &r.attempts, &r.leaseID, &r.leaseExp, &r.createdAt, &r.updatedAt, &r.expiresAt,
			&r.result, &r.errCode); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		id := deterministicID("lprep", r.acctID, r.storageID, r.runID)
		driveID := ""
		if r.storageID != "__unscoped__" {
			driveID = m.normalizeDriveOrKeep(r.storageID)
		}
		resultJSON := []byte("{}")
		if r.result != nil && json.Valid([]byte(*r.result)) {
			resultJSON = []byte(*r.result)
		}
		payload := mustMarshalJSON(map[string]any{
			"workflowRunId": r.runID, "mediaType": r.mediaType, "tmdbId": r.tmdbID,
			"descriptor": jsonOrDefault(r.desc, "{}"), "searchConfigFingerprint": r.fp,
			"expiresAt": r.expiresAt, "errorCode": r.errCode,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, kind, status, payload, result, attempts, lease_id, lease_expires_at, started_at, updated_at
			)
			VALUES ($1, $2, $3, 'library_prepare', $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11)
			ON CONFLICT (id)
			DO UPDATE SET
				status = EXCLUDED.status,
				payload = EXCLUDED.payload,
				result = EXCLUDED.result,
				attempts = EXCLUDED.attempts,
				lease_id = EXCLUDED.lease_id,
				lease_expires_at = EXCLUDED.lease_expires_at,
				updated_at = EXCLUDED.updated_at
		`, id, r.acctID, nilIfEmpty(driveID), r.status, payload, resultJSON, r.attempts, r.leaseID, parseTimePtr(r.leaseExp),
			parseTimeOrNow(r.createdAt, m.now), parseTimeOrNow(r.updatedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryAutoOrgTasks(ctx context.Context) error {
	if !m.hasTable("library_auto_organization_tasks") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, config_id, status, batch_id, operation_key,
		       file_ids::text, attempts, last_error, next_attempt_at::text, lease_id, lease_expires_at::text,
		       last_checked_at::text, created_at::text, updated_at::text
		FROM public.library_auto_organization_tasks
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, taskID, configID, status, fileIDs, createdAt, updatedAt string
		batchID, opKey, lastErr, nextAttempt, leaseID, leaseExp, lastChecked       *string
		attempts                                                                   int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.configID, &r.status, &r.batchID, &r.opKey,
			&r.fileIDs, &r.attempts, &r.lastErr, &r.nextAttempt, &r.leaseID, &r.leaseExp, &r.lastChecked,
			&r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		id := deterministicID("laorg", r.acctID, r.storageID, r.taskID)
		driveID := m.normalizeDriveOrKeep(r.storageID)
		payload := mustMarshalJSON(map[string]any{
			"taskId": r.taskID, "configId": r.configID, "batchId": r.batchID, "operationKey": r.opKey,
			"fileIds": jsonOrDefault(r.fileIDs, "[]"), "lastError": r.lastErr, "lastCheckedAt": r.lastChecked,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.jobs (
				id, account_id, drive_id, kind, status, payload, attempts, next_attempt_at, lease_id, lease_expires_at, started_at, updated_at
			)
			VALUES ($1, $2, $3, 'library_auto_organize', $4, $5::jsonb, $6, $7, $8, $9, $10, $11)
			ON CONFLICT (id)
			DO UPDATE SET
				status = EXCLUDED.status,
				payload = EXCLUDED.payload,
				attempts = EXCLUDED.attempts,
				next_attempt_at = EXCLUDED.next_attempt_at,
				lease_id = EXCLUDED.lease_id,
				lease_expires_at = EXCLUDED.lease_expires_at,
				updated_at = EXCLUDED.updated_at
		`, id, r.acctID, nilIfEmpty(driveID), r.status, payload, r.attempts, parseTimePtr(r.nextAttempt),
			r.leaseID, parseTimePtr(r.leaseExp), parseTimeOrNow(r.createdAt, m.now), parseTimeOrNow(r.updatedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("jobs", 1)
	}
	return nil
}

func (m *migrator) migrateLibraryAutoOrgItems(ctx context.Context) error {
	if !m.hasTable("library_auto_organization_items") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, task_id, file_id, batch_id, status, updated_at::text
		FROM public.library_auto_organization_items
	`)
	if err != nil {
		return err
	}
	type row struct{ acctID, storageID, taskID, fileID, batchID, status, updatedAt string }
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.taskID, &r.fileID, &r.batchID, &r.status, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "taskId": r.taskID,
			"fileId": r.fileID, "batchId": r.batchID, "status": r.status, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "library_auto_org_item", r.acctID, r.storageID+":"+r.taskID+":"+r.fileID, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryNamingDirs(ctx context.Context) error {
	if !m.hasTable("library_acquisition_naming_directories") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, media_type, tmdb_id, directory_key,
		       root_directory_id, relative_path, directory_id, status, updated_at::text
		FROM public.library_acquisition_naming_directories
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, mediaType, dirKey, rootDirID, relPath, status, updatedAt string
		tmdbID                                                                      int
		dirID                                                                       *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.mediaType, &r.tmdbID, &r.dirKey, &r.rootDirID, &r.relPath, &r.dirID, &r.status, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "mediaType": r.mediaType, "tmdbId": r.tmdbID,
			"directoryKey": r.dirKey, "rootDirectoryId": r.rootDirID, "relativePath": r.relPath,
			"directoryId": r.dirID, "status": r.status, "updatedAt": r.updatedAt,
		})
		k := fmt.Sprintf("%s:%s:%d:%s", r.storageID, r.mediaType, r.tmdbID, r.dirKey)
		if err := m.putKV(ctx, "library_naming_dir", r.acctID, k, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryNamingFiles(ctx context.Context) error {
	if !m.hasTable("library_acquisition_naming_files") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, media_type, tmdb_id, workflow_run_id, file_id, attempt_id, kind,
		       original_directory_id, original_name, target_directory_id, target_name, episode_codes::text, status, reason, updated_at::text
		FROM public.library_acquisition_naming_files
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, mediaType, runID, fileID, attemptID, kind, origDir, origName, dstDir, dstName, epCodes, status, updatedAt string
		tmdbID                                                                                                                       int
		reason                                                                                                                       *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.mediaType, &r.tmdbID, &r.runID, &r.fileID, &r.attemptID, &r.kind,
			&r.origDir, &r.origName, &r.dstDir, &r.dstName, &r.epCodes, &r.status, &r.reason, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "mediaType": r.mediaType, "tmdbId": r.tmdbID,
			"workflowRunId": r.runID, "fileId": r.fileID, "attemptId": r.attemptID, "kind": r.kind,
			"originalDirectoryId": r.origDir, "originalName": r.origName,
			"targetDirectoryId": r.dstDir, "targetName": r.dstName,
			"episodeCodes": jsonOrDefault(r.epCodes, "[]"), "status": r.status, "reason": r.reason, "updatedAt": r.updatedAt,
		})
		k := fmt.Sprintf("%s:%s:%d:%s:%s", r.storageID, r.mediaType, r.tmdbID, r.runID, r.fileID)
		if err := m.putKV(ctx, "library_naming_file", r.acctID, k, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateLibraryOrganizedIndex(ctx context.Context) error {
	if !m.hasTable("library_organized_index") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, file_id, parent_directory_id, target_root_id,
		       organized_name, organized_relative_path, template_fingerprint, source,
		       media_title_id, tracked_season_id, identity::text,
		       drift_status, drift_reason,
		       observed_task_id, observed_parent_directory_id, observed_name, observed_relative_path,
		       expected_name, expected_relative_path, expected_template_fingerprint,
		       ignored_name, ignored_parent_directory_id, ignored_template_fingerprint, ignored_at::text,
		       organized_at::text, last_seen_at::text, updated_at::text
		FROM public.library_organized_index
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, fileID, parentID, targetRootID, orgName, orgRelPath, tmplFP, source, titleID, seasonID, identity, driftStatus string
		driftReason, obsTaskID, obsParentID, obsName, obsRelPath, expName, expRelPath, expTmplFP                                         *string
		ignName, ignParentID, ignTmplFP, ignAt                                                                                           *string
		orgAt, lastSeenAt, updatedAt                                                                                                     string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(
			&r.acctID, &r.storageID, &r.fileID, &r.parentID, &r.targetRootID,
			&r.orgName, &r.orgRelPath, &r.tmplFP, &r.source,
			&r.titleID, &r.seasonID, &r.identity,
			&r.driftStatus, &r.driftReason,
			&r.obsTaskID, &r.obsParentID, &r.obsName, &r.obsRelPath,
			&r.expName, &r.expRelPath, &r.expTmplFP,
			&r.ignName, &r.ignParentID, &r.ignTmplFP, &r.ignAt,
			&r.orgAt, &r.lastSeenAt, &r.updatedAt,
		); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		id := deterministicID("file", r.acctID, driveID, r.fileID)
		workID := m.seasonToWork[r.seasonID+"\x00"+driveID]
		if workID == "" {
			workID = m.seasonOnlyToWork[r.seasonID]
		}
		// 完整保留漂移状态与忽略快照全部字段
		orgState := mustMarshalJSON(map[string]any{
			"parentDirectoryId":           r.parentID,
			"targetRootId":                r.targetRootID,
			"organizedName":               r.orgName,
			"organizedRelativePath":       r.orgRelPath,
			"templateFingerprint":         r.tmplFP,
			"source":                      r.source,
			"mediaTitleId":                r.titleID,
			"trackedSeasonId":             r.seasonID,
			"identity":                    jsonOrDefault(r.identity, "{}"),
			"driftStatus":                 r.driftStatus,
			"driftReason":                 r.driftReason,
			"observedTaskId":              r.obsTaskID,
			"observedParentDirectoryId":   r.obsParentID,
			"observedName":                r.obsName,
			"observedRelativePath":        r.obsRelPath,
			"expectedName":                r.expName,
			"expectedRelativePath":        r.expRelPath,
			"expectedTemplateFingerprint": r.expTmplFP,
			"ignoredName":                 r.ignName,
			"ignoredParentDirectoryId":    r.ignParentID,
			"ignoredTemplateFingerprint":  r.ignTmplFP,
			"ignoredAt":                   r.ignAt,
			"organizedAt":                 r.orgAt,
			"lastSeenAt":                  r.lastSeenAt,
			"updatedAt":                   r.updatedAt,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.files (
				id, account_id, drive_id, file_id, parent_id, path, name, is_dir, work_id, organized_state, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9::jsonb, now())
			ON CONFLICT (account_id, drive_id, file_id)
			DO UPDATE SET
				parent_id = COALESCE(NULLIF(xunying_v2.files.parent_id, ''), EXCLUDED.parent_id),
				work_id = COALESCE(xunying_v2.files.work_id, EXCLUDED.work_id),
				organized_state = EXCLUDED.organized_state,
				updated_at = now()
		`, id, r.acctID, driveID, r.fileID, r.parentID, r.orgRelPath, r.orgName, nilIfEmpty(workID), orgState)
		if err != nil {
			return err
		}
		m.addCount("files", 1)
	}
	return nil
}

// -----------------------------------------------------------------------------
// STRM 7 表
// -----------------------------------------------------------------------------

func (m *migrator) migrateSTRMTables(ctx context.Context) error {
	steps := []func(context.Context) error{
		m.migrateSTRMSettings,
		m.migrateSTRMMappings,
		m.migrateSTRMEntries,
		m.migrateSTRMScrapeRecords,
		m.migrateSTRMConflicts,
		m.migrateSTRMDeleteEvents,
		m.migrateSTRMDirectoryIndex,
	}
	for _, fn := range steps {
		if err := fn(ctx); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSTRMSettings(ctx context.Context) error {
	if !m.hasTable("strm_settings") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, enabled, openlist_base_url, openlist_auth_mode, openlist_username,
		       openlist_token_encrypted, openlist_password_encrypted, play_url_prefix, url_encoding_mode,
		       daily_reconcile_enabled, daily_reconcile_hour, cloud_missing_abort_threshold_count,
		       cloud_missing_abort_threshold_ratio, delete_sync_mode, delete_batch_fuse_count,
		       delete_delay_seconds, emby_webhook_secret_encrypted, scraper_config::text, updated_at::text
		FROM public.strm_settings
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, baseURL, authMode, username, playPrefix, urlEnc, delMode, scraperCfg, updatedAt string
		tokenEnc, passEnc, webhookEnc                                                           *string
		enabled, dailyEnabled                                                                   bool
		dailyHour, abortCount, fuseCount, delDelay                                              int
		abortRatio                                                                              float64
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(
			&r.acctID, &r.enabled, &r.baseURL, &r.authMode, &r.username,
			&r.tokenEnc, &r.passEnc, &r.playPrefix, &r.urlEnc,
			&r.dailyEnabled, &r.dailyHour, &r.abortCount,
			&r.abortRatio, &r.delMode, &r.fuseCount,
			&r.delDelay, &r.webhookEnc, &r.scraperCfg, &r.updatedAt,
		); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// 原样保留所有 *_encrypted 密文字节，不做任何解密或重加密。
	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"accountId":                       r.acctID,
			"enabled":                         r.enabled,
			"openlistBaseUrl":                 r.baseURL,
			"openlistAuthMode":                r.authMode,
			"openlistUsername":                r.username,
			"openlistTokenEncrypted":          r.tokenEnc,
			"openlistPasswordEncrypted":       r.passEnc,
			"playUrlPrefix":                   r.playPrefix,
			"urlEncodingMode":                 r.urlEnc,
			"dailyReconcileEnabled":           r.dailyEnabled,
			"dailyReconcileHour":              r.dailyHour,
			"cloudMissingAbortThresholdCount": r.abortCount,
			"cloudMissingAbortThresholdRatio": r.abortRatio,
			"deleteSyncMode":                  r.delMode,
			"deleteBatchFuseCount":            r.fuseCount,
			"deleteDelaySeconds":              r.delDelay,
			"embyWebhookSecretEncrypted":      r.webhookEnc,
			"scraperConfig":                   jsonOrDefault(r.scraperCfg, "{}"),
			"updatedAt":                       r.updatedAt,
		})
		if err := m.putKV(ctx, "strm_settings", r.acctID, "default", val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSTRMMappings(ctx context.Context) error {
	if !m.hasTable("strm_directory_mappings") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, connected_storage_id, storage_label, remote_root_id, remote_root_path,
		       openlist_path, local_subpath, emby_path_prefix, media_kind, copy_subtitles,
		       upload_scraped_to_cloud, enabled, created_at::text, updated_at::text
		FROM public.strm_directory_mappings
	`)
	if err != nil {
		return err
	}
	type row struct {
		id, acctID, storageID, storageLabel, remoteRootPath, openlistPath, localSubpath, embyPrefix, mediaKind, createdAt, updatedAt string
		remoteRootID                                                                                                                 *string
		copySubs, uploadScraped, enabled                                                                                             bool
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.acctID, &r.storageID, &r.storageLabel, &r.remoteRootID, &r.remoteRootPath,
			&r.openlistPath, &r.localSubpath, &r.embyPrefix, &r.mediaKind, &r.copySubs, &r.uploadScraped, &r.enabled,
			&r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"id": r.id, "connectedStorageId": m.normalizeDriveOrKeep(r.storageID), "storageLabel": r.storageLabel,
			"remoteRootId": r.remoteRootID, "remoteRootPath": r.remoteRootPath, "openlistPath": r.openlistPath,
			"localSubpath": r.localSubpath, "embyPathPrefix": r.embyPrefix, "mediaKind": r.mediaKind,
			"copySubtitles": r.copySubs, "uploadScrapedToCloud": r.uploadScraped, "enabled": r.enabled,
			"createdAt": r.createdAt, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "strm_mapping", r.acctID, r.id, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSTRMEntries(ctx context.Context) error {
	if !m.hasTable("strm_entries") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, mapping_id, connected_storage_id, remote_file_id, remote_path, openlist_path,
		       local_strm_path, file_size_bytes, tmdb_id, media_type, title, year, season_number,
		       episode_codes::text, strm_hash, scrape_status, cloud_upload_status, status,
		       last_seen_at::text, created_at::text, updated_at::text
		FROM public.strm_entries
	`)
	if err != nil {
		return err
	}
	type row struct {
		id, acctID, mappingID, storageID, remotePath, openlistPath, localPath, epCodes, strmHash, scrapeStatus, cloudStatus, status, lastSeen, createdAt, updatedAt string
		remoteFileID, mediaType, title                                                                                                                              *string
		fileSize                                                                                                                                                    *int64
		tmdbID, year, seasonNumber                                                                                                                                  *int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.acctID, &r.mappingID, &r.storageID, &r.remoteFileID, &r.remotePath, &r.openlistPath,
			&r.localPath, &r.fileSize, &r.tmdbID, &r.mediaType, &r.title, &r.year, &r.seasonNumber,
			&r.epCodes, &r.strmHash, &r.scrapeStatus, &r.cloudStatus, &r.status, &r.lastSeen, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		fileID := strPtrVal(r.remoteFileID)
		if fileID == "" {
			fileID = "strm:" + r.id
		}
		v2ID := deterministicID("file", r.acctID, driveID, fileID)
		var size int64
		if r.fileSize != nil {
			size = *r.fileSize
		}
		strmState := mustMarshalJSON(map[string]any{
			"id": r.id, "mappingId": r.mappingID, "remoteFileId": r.remoteFileID,
			"remotePath": r.remotePath, "openlistPath": r.openlistPath, "localStrmPath": r.localPath,
			"strmHash": r.strmHash, "scrapeStatus": r.scrapeStatus, "cloudUploadStatus": r.cloudStatus,
			"status": r.status, "lastSeenAt": r.lastSeen, "createdAt": r.createdAt, "updatedAt": r.updatedAt,
			"title": r.title, "year": r.year,
		})
		name := r.remotePath
		if idx := strings.LastIndexAny(name, `/\`); idx >= 0 {
			name = name[idx+1:]
		}
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.files (
				id, account_id, drive_id, file_id, path, name, is_dir, size_bytes,
				tmdb_id, media_type, season_number, episode_codes, strm_state, updated_at
			)
			VALUES ($1, $2, $3, $4, $5, $6, false, $7, $8, $9, $10, $11, $12::jsonb, now())
			ON CONFLICT (account_id, drive_id, file_id)
			DO UPDATE SET
				strm_state = EXCLUDED.strm_state,
				tmdb_id = COALESCE(xunying_v2.files.tmdb_id, EXCLUDED.tmdb_id),
				media_type = COALESCE(xunying_v2.files.media_type, EXCLUDED.media_type),
				season_number = COALESCE(xunying_v2.files.season_number, EXCLUDED.season_number),
				updated_at = now()
		`, v2ID, r.acctID, driveID, fileID, r.remotePath, name, size, r.tmdbID, r.mediaType, r.seasonNumber, parseStringSlice(r.epCodes), strmState)
		if err != nil {
			return err
		}
		m.addCount("files", 1)
		if err := m.putKV(ctx, "strm_entry", r.acctID, r.id, strmState, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSTRMScrapeRecords(ctx context.Context) error {
	if !m.hasTable("strm_scrape_records") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, media_type, tmdb_id, metadata_json::text, ratings_json::text, external_ids_json::text, written_files::text, updated_at::text
		FROM public.strm_scrape_records
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, mediaType, meta, ratings, extIDs, written, updatedAt string
		tmdbID                                                       int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.mediaType, &r.tmdbID, &r.meta, &r.ratings, &r.extIDs, &r.written, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"mediaType": r.mediaType, "tmdbId": r.tmdbID,
			"metadata": jsonOrDefault(r.meta, "{}"), "ratings": jsonOrDefault(r.ratings, "{}"),
			"externalIds": jsonOrDefault(r.extIDs, "{}"), "writtenFiles": jsonOrDefault(r.written, "[]"),
			"updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "strm_scrape", r.acctID, fmt.Sprintf("%s:%d", r.mediaType, r.tmdbID), val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSTRMConflicts(ctx context.Context) error {
	if !m.hasTable("strm_conflicts") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, identity_key, media_type, tmdb_id, title, year, season_number, episode_code,
		       existing_side::text, incoming_side::text, status, resolved_at::text, created_at::text, updated_at::text
		FROM public.strm_conflicts
	`)
	if err != nil {
		return err
	}
	type row struct {
		id, acctID, identityKey, mediaType, title, existingSide, incomingSide, status, createdAt, updatedAt string
		tmdbID, year, seasonNumber                                                                          *int
		epCode, resolvedAt                                                                                  *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.acctID, &r.identityKey, &r.mediaType, &r.tmdbID, &r.title, &r.year, &r.seasonNumber,
			&r.epCode, &r.existingSide, &r.incomingSide, &r.status, &r.resolvedAt, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"id": r.id, "identityKey": r.identityKey, "mediaType": r.mediaType, "tmdbId": r.tmdbID,
			"title": r.title, "year": r.year, "seasonNumber": r.seasonNumber, "episodeCode": r.epCode,
			"existingSide": jsonOrDefault(r.existingSide, "{}"), "incomingSide": jsonOrDefault(r.incomingSide, "{}"),
			"status": r.status, "resolvedAt": r.resolvedAt, "createdAt": r.createdAt, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "strm_conflict", r.acctID, r.id, val, nil); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateSTRMDeleteEvents(ctx context.Context) error {
	if !m.hasTable("strm_delete_events") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, entry_id, source, local_strm_path, connected_storage_id, remote_file_id,
		       remote_path, openlist_path, media_title, status, fuse_reason, error_message,
		       detected_at::text, resolved_at::text, updated_at::text
		FROM public.strm_delete_events
	`)
	if err != nil {
		return err
	}
	type row struct {
		id, acctID, source, localPath, storageID, remotePath, openlistPath, status, detectedAt, updatedAt string
		entryID, remoteFileID, mediaTitle, fuseReason, errMsg, resolvedAt                                 *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.acctID, &r.entryID, &r.source, &r.localPath, &r.storageID, &r.remoteFileID,
			&r.remotePath, &r.openlistPath, &r.mediaTitle, &r.status, &r.fuseReason, &r.errMsg,
			&r.detectedAt, &r.resolvedAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		driveID := m.normalizeDriveOrKeep(r.storageID)
		level := "warn"
		if r.status == "failed" || r.fuseReason != nil {
			level = "error"
		}
		title := strPtrVal(r.mediaTitle)
		if title == "" {
			title = r.localPath
		}
		msg := strPtrVal(r.errMsg)
		if msg == "" {
			msg = strPtrVal(r.fuseReason)
		}
		payload := mustMarshalJSON(map[string]any{
			"entryId": r.entryID, "source": r.source, "localStrmPath": r.localPath,
			"remoteFileId": r.remoteFileID, "remotePath": r.remotePath, "openlistPath": r.openlistPath,
			"status": r.status, "fuseReason": r.fuseReason, "errorMessage": r.errMsg,
			"resolvedAt": r.resolvedAt, "updatedAt": r.updatedAt,
		})
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.events (
				id, account_id, drive_id, category, kind, level, read, title, message, payload, created_at
			)
			VALUES ($1, $2, $3, 'strm_delete', 'strm_delete', $4, $5, $6, $7, $8::jsonb, $9)
			ON CONFLICT (id)
			DO UPDATE SET level = EXCLUDED.level, read = EXCLUDED.read, title = EXCLUDED.title, message = EXCLUDED.message, payload = EXCLUDED.payload
		`, r.id, r.acctID, nilIfEmpty(driveID), level, r.resolvedAt != nil, title, msg, payload, parseTimeOrNow(r.detectedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("events", 1)
	}
	return nil
}

func (m *migrator) migrateSTRMDirectoryIndex(ctx context.Context) error {
	if !m.hasTable("strm_directory_index") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, mapping_id, dir_path, dir_modified, entries_json::text, indexed_at::text
		FROM public.strm_directory_index
	`)
	if err != nil {
		return err
	}
	type row struct{ acctID, mappingID, dirPath, dirModified, entries, indexedAt string }
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.mappingID, &r.dirPath, &r.dirModified, &r.entries, &r.indexedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"mappingId": r.mappingID, "dirPath": r.dirPath, "dirModified": r.dirModified,
			"entries": jsonOrDefault(r.entries, "[]"), "indexedAt": r.indexedAt,
		})
		if err := m.putKV(ctx, "strm_dir_index", r.acctID, r.mappingID+":"+r.dirPath, val, nil); err != nil {
			return err
		}
	}
	return nil
}

// -----------------------------------------------------------------------------
// 小雅 / 社区解锁 / 签到 / 115 生活流 / 媒体服务器审计（6 张）
// -----------------------------------------------------------------------------

func (m *migrator) migrateXiaoyaTables(ctx context.Context) error {
	if m.hasTable("xiaoya_share_mounts") {
		m.markTableImported()
		rows, err := m.tx.Query(ctx, `
			SELECT mount_path, share_kind, share_id, share_pwd, folder_id, source_file, synced_at::text
			FROM public.xiaoya_share_mounts
		`)
		if err != nil {
			return err
		}
		type row struct{ mountPath, shareKind, shareID, sharePwd, folderID, sourceFile, syncedAt string }
		var list []row
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.mountPath, &r.shareKind, &r.shareID, &r.sharePwd, &r.folderID, &r.sourceFile, &r.syncedAt); err != nil {
				rows.Close()
				return err
			}
			list = append(list, r)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, r := range list {
			val := mustMarshalJSON(map[string]any{
				"mountPath": r.mountPath, "shareKind": r.shareKind, "shareId": r.shareID,
				"sharePwd": r.sharePwd, "folderId": r.folderID, "sourceFile": r.sourceFile, "syncedAt": r.syncedAt,
			})
			if err := m.putKV(ctx, "xiaoya_mount", "", r.mountPath, val, nil); err != nil {
				return err
			}
		}
	}

	if !m.hasTable("xiaoya_index_entries") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT entry_key, raw_title, normalized_title, douban_id, media_type, year,
		       share_kind, mount_path, share_id, share_pwd, folder_id, entry_path,
		       file_size_bytes, updated_at
		FROM public.xiaoya_index_entries
	`)
	if err != nil {
		return err
	}
	var copyRows [][]any
	for rows.Next() {
		var entryKey, rawTitle, normTitle, shareKind, mountPath, shareID, sharePwd, folderID, entryPath string
		var doubanID, mediaType *string
		var year *int
		var fileSize *int64
		var updatedAt time.Time
		if err := rows.Scan(&entryKey, &rawTitle, &normTitle, &doubanID, &mediaType, &year,
			&shareKind, &mountPath, &shareID, &sharePwd, &folderID, &entryPath, &fileSize, &updatedAt); err != nil {
			rows.Close()
			return err
		}
		copyRows = append(copyRows, []any{
			entryKey, rawTitle, normTitle, doubanID, mediaType, year,
			shareKind, mountPath, shareID, sharePwd, folderID, entryPath, fileSize, updatedAt.UTC(),
		})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	if len(copyRows) == 0 {
		return nil
	}

	// 使用事务临时表 + pgx.CopyFrom + ON CONFLICT DO UPDATE，兼顾数十万级极速与 100% 幂等。
	if _, err := m.tx.Exec(ctx, `
		CREATE TEMP TABLE _v2_xiaoya_stage (
			LIKE xunying_v2.xiaoya_index INCLUDING DEFAULTS
		) ON COMMIT DROP
	`); err != nil {
		return err
	}
	cols := []string{
		"entry_key", "raw_title", "normalized_title", "douban_id", "media_type", "year",
		"share_kind", "mount_path", "share_id", "share_pwd", "folder_id", "entry_path",
		"file_size_bytes", "updated_at",
	}
	if _, err := m.tx.CopyFrom(ctx, pgx.Identifier{"_v2_xiaoya_stage"}, cols, pgx.CopyFromRows(copyRows)); err != nil {
		return err
	}
	tag, err := m.tx.Exec(ctx, `
		INSERT INTO xunying_v2.xiaoya_index (
			entry_key, raw_title, normalized_title, douban_id, media_type, year,
			share_kind, mount_path, share_id, share_pwd, folder_id, entry_path,
			file_size_bytes, updated_at
		)
		SELECT entry_key, raw_title, normalized_title, douban_id, media_type, year,
		       share_kind, mount_path, share_id, share_pwd, folder_id, entry_path,
		       file_size_bytes, updated_at
		FROM _v2_xiaoya_stage
		ON CONFLICT (entry_key)
		DO UPDATE SET
			raw_title = EXCLUDED.raw_title,
			normalized_title = EXCLUDED.normalized_title,
			douban_id = EXCLUDED.douban_id,
			media_type = EXCLUDED.media_type,
			year = EXCLUDED.year,
			share_kind = EXCLUDED.share_kind,
			mount_path = EXCLUDED.mount_path,
			share_id = EXCLUDED.share_id,
			share_pwd = EXCLUDED.share_pwd,
			folder_id = EXCLUDED.folder_id,
			entry_path = EXCLUDED.entry_path,
			file_size_bytes = EXCLUDED.file_size_bytes,
			updated_at = EXCLUDED.updated_at
	`)
	if err != nil {
		return err
	}
	m.addCount("xiaoya_index", tag.RowsAffected())
	return nil
}

func (m *migrator) migrateCommunityUnlockCache(ctx context.Context) error {
	if !m.hasTable("community_unlock_cache") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, source, slug, tmdb_id, media_type, title_key, unlock_cost, status,
		       unlocked_url, drive_brand, provider_payload::text, error_message,
		       unlocked_at::text, expires_at::text, created_at::text, updated_at::text
		FROM public.community_unlock_cache
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, source, slug, titleKey, status, providerPayload, createdAt, updatedAt string
		tmdbID                                                                        *int
		mediaType, unlockedURL, driveBrand, errMsg, unlockedAt, expiresAt             *string
		unlockCost                                                                    int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.source, &r.slug, &r.tmdbID, &r.mediaType, &r.titleKey, &r.unlockCost,
			&r.status, &r.unlockedURL, &r.driveBrand, &r.providerPayload, &r.errMsg,
			&r.unlockedAt, &r.expiresAt, &r.createdAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"source": r.source, "slug": r.slug, "tmdbId": r.tmdbID, "mediaType": r.mediaType,
			"titleKey": r.titleKey, "unlockCost": r.unlockCost, "status": r.status,
			"unlockedUrl": r.unlockedURL, "driveBrand": r.driveBrand,
			"providerPayload": jsonOrDefault(r.providerPayload, "{}"),
			"errorMessage": r.errMsg, "unlockedAt": r.unlockedAt, "expiresAt": r.expiresAt,
			"createdAt": r.createdAt, "updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "community_unlock", r.acctID, r.source+":"+r.slug, val, parseTimePtr(r.expiresAt)); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateCheckinLogs(ctx context.Context) error {
	if !m.hasTable("checkin_logs") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT id, account_id, channel, checkin_date, status, trigger_source, reward_summary,
		       error_message, attempt_count, details::text, started_at::text, finished_at::text, updated_at::text
		FROM public.checkin_logs
	`)
	if err != nil {
		return err
	}
	type row struct {
		id, acctID, channel, checkinDate, status, triggerSource, rewardSummary, details, startedAt, updatedAt string
		errMsg, finishedAt                                                                                    *string
		attemptCount                                                                                          int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.acctID, &r.channel, &r.checkinDate, &r.status, &r.triggerSource,
			&r.rewardSummary, &r.errMsg, &r.attemptCount, &r.details, &r.startedAt, &r.finishedAt, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// 完整保留 115 manual_confirmed 等全部签到状态与奖励详情
	for _, r := range list {
		level := "info"
		if r.status == "failed" {
			level = "error"
		} else if r.status == "skipped" {
			level = "warn"
		}
		payload := mustMarshalJSON(map[string]any{
			"checkinDate":   r.checkinDate,
			"status":        r.status,
			"triggerSource": r.triggerSource,
			"rewardSummary": r.rewardSummary,
			"errorMessage":  r.errMsg,
			"attemptCount":  r.attemptCount,
			"details":       jsonOrDefault(r.details, "{}"),
			"startedAt":     r.startedAt,
			"finishedAt":    r.finishedAt,
			"updatedAt":     r.updatedAt,
		})
		title := fmt.Sprintf("%s 签到（%s）", r.channel, r.checkinDate)
		msg := r.rewardSummary
		if msg == "" {
			msg = strPtrVal(r.errMsg)
		}
		_, err := m.tx.Exec(ctx, `
			INSERT INTO xunying_v2.events (
				id, account_id, category, kind, level, read, title, message, payload, created_at
			)
			VALUES ($1, $2, 'checkin', $3, $4, true, $5, $6, $7::jsonb, $8)
			ON CONFLICT (id)
			DO UPDATE SET
				level = EXCLUDED.level,
				title = EXCLUDED.title,
				message = EXCLUDED.message,
				payload = EXCLUDED.payload
		`, r.id, r.acctID, r.channel, level, title, msg, payload, parseTimeOrNow(r.startedAt, m.now))
		if err != nil {
			return err
		}
		m.addCount("events", 1)
	}
	return nil
}

func (m *migrator) migratePan115LifeCursors(ctx context.Context) error {
	if !m.hasTable("pan115_life_cursors") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, connected_storage_id, enabled, poll_interval_seconds, debounce_seconds,
		       last_event_id, last_event_time, consecutive_405_count, cooldown_until::text,
		       circuit_state, last_error, last_error_code, last_polled_at::text,
		       last_success_at::text, last_event_count, updated_at::text
		FROM public.pan115_life_cursors
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, storageID, circuitState, updatedAt                    string
		enabled                                                       bool
		pollSec, debounceSec, count405, lastEventCount                int
		lastEventTime                                                 int64
		lastEventID, cooldownUntil, lastErr, lastErrCode, lastPolled  *string
		lastSuccess                                                   *string
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.storageID, &r.enabled, &r.pollSec, &r.debounceSec,
			&r.lastEventID, &r.lastEventTime, &r.count405, &r.cooldownUntil,
			&r.circuitState, &r.lastErr, &r.lastErrCode, &r.lastPolled,
			&r.lastSuccess, &r.lastEventCount, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	// 完整回填 115 生活事件游标与 paused / auth_failed 熔断状态，严禁复位为初始状态。
	for _, r := range list {
		cursor := mustMarshalJSON(map[string]any{
			"enabled":             r.enabled,
			"pollIntervalSeconds": r.pollSec,
			"debounceSeconds":     r.debounceSec,
			"lastEventId":         r.lastEventID,
			"lastEventTime":       r.lastEventTime,
			"consecutive405Count": r.count405,
			"cooldownUntil":       r.cooldownUntil,
			"circuitState":        r.circuitState,
			"lastError":           r.lastErr,
			"lastErrorCode":       r.lastErrCode,
			"lastPolledAt":        r.lastPolled,
			"lastSuccessAt":       r.lastSuccess,
			"lastEventCount":      r.lastEventCount,
			"updatedAt":           r.updatedAt,
		})
		driveID, ok := m.resolveDrive(r.storageID)
		if !ok {
			m.warn("115 生活事件游标 %s 找不到对应网盘，已保留至 kv_cache(orphan_pan115_life_cursor)", r.storageID)
			if err := m.putKV(ctx, "orphan_pan115_life_cursor", r.acctID, r.storageID, cursor, nil); err != nil {
				return err
			}
			continue
		}
		if _, err := m.tx.Exec(ctx, `
			UPDATE xunying_v2.drives
			SET life_cursor = $2::jsonb, updated_at = now()
			WHERE id = $1
		`, driveID, cursor); err != nil {
			return err
		}
	}
	return nil
}

func (m *migrator) migrateMediaServerAuditState(ctx context.Context) error {
	if !m.hasTable("media_server_audit_state") {
		return nil
	}
	m.markTableImported()

	rows, err := m.tx.Query(ctx, `
		SELECT account_id, server_kind, item_key, audit_kind, media_type, tmdb_id, season_number,
		       signature, status, last_enqueued_at::text, last_workflow_run_id, payload::text, updated_at::text
		FROM public.media_server_audit_state
	`)
	if err != nil {
		return err
	}
	type row struct {
		acctID, serverKind, itemKey, auditKind, signature, status, payload, updatedAt string
		mediaType, lastEnqueuedAt, lastRunID                                          *string
		tmdbID, seasonNumber                                                          *int
	}
	var list []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.acctID, &r.serverKind, &r.itemKey, &r.auditKind, &r.mediaType, &r.tmdbID, &r.seasonNumber,
			&r.signature, &r.status, &r.lastEnqueuedAt, &r.lastRunID, &r.payload, &r.updatedAt); err != nil {
			rows.Close()
			return err
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()

	for _, r := range list {
		val := mustMarshalJSON(map[string]any{
			"serverKind": r.serverKind, "itemKey": r.itemKey, "auditKind": r.auditKind,
			"mediaType": r.mediaType, "tmdbId": r.tmdbID, "seasonNumber": r.seasonNumber,
			"signature": r.signature, "status": r.status, "lastEnqueuedAt": r.lastEnqueuedAt,
			"lastWorkflowRunId": r.lastRunID, "payload": jsonOrDefault(r.payload, "{}"),
			"updatedAt": r.updatedAt,
		})
		if err := m.putKV(ctx, "media_server_audit", r.acctID, r.serverKind+":"+r.itemKey, val, nil); err != nil {
			return err
		}
	}
	return nil
}

// -----------------------------------------------------------------------------
// 轻量辅助
// -----------------------------------------------------------------------------

func jsonOrDefault(raw, fallback string) json.RawMessage {
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" && json.Valid([]byte(trimmed)) {
		return json.RawMessage(trimmed)
	}
	return json.RawMessage(fallback)
}

func parseStringSlice(raw string) []string {
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return []string{}
	}
	return out
}
