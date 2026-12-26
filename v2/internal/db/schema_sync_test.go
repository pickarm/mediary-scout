package db

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestSchemaV2FilesStayInSync(t *testing.T) {
	diskDB, err := os.ReadFile("schema_v2.sql")
	if err != nil {
		t.Fatalf("读取 internal/db/schema_v2.sql 失败: %v", err)
	}
	diskSQL, err := os.ReadFile(filepath.Join("..", "..", "sql", "schema_v2.sql"))
	if err != nil {
		t.Fatalf("读取 v2/sql/schema_v2.sql 失败: %v", err)
	}
	if !bytes.Equal(diskDB, diskSQL) {
		t.Fatalf("v2/internal/db/schema_v2.sql 与 v2/sql/schema_v2.sql 内容不一致，请保持两份文件逐字节同步")
	}
	if !bytes.Equal([]byte(SchemaSQL), diskSQL) {
		t.Fatalf("内嵌 SchemaSQL 与 v2/sql/schema_v2.sql 内容不一致")
	}
}
