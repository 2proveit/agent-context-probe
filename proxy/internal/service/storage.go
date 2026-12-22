package service

import (
	"github.com/seifghazi/claude-code-monitor/internal/config"
	"github.com/seifghazi/claude-code-monitor/internal/model"
)

type StorageService interface {
	Close() error
	SaveRequest(request *model.RequestLog) (string, error)
	GetRequests(page, limit int) ([]model.RequestLog, int, error)
	ClearRequests() (int, error)
	UpdateRequestWithGrading(requestID string, grade *model.PromptGrade) error
	UpdateRequestWithResponse(request *model.RequestLog) error
	EnsureDirectoryExists() error
	GetRequestByShortID(shortID string) (*model.RequestLog, string, error)
	GetConfig() *config.StorageConfig
	GetAllRequests(modelFilter, headerFilter, sinceFilter string) ([]*model.RequestLog, error)
	GetRequestIndex(modelFilter, headerFilter, sinceFilter string) ([]model.RequestIndexEntry, error)
	GetRequestsByIDs(ids []string) ([]*model.RequestLog, error)
}
