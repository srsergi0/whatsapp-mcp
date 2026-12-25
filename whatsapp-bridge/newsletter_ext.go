package main

import (
	"context"
	"encoding/json"

	"github.com/polymorfa/hypermeow"
	"github.com/polymorfa/hypermeow/types"
)

// Mex query IDs defined inside upstream whatsmeow (newsletter.go) that are not
// exposed as public methods, invoked via Client.DangerousInternals().SendMexIQ.
const (
	mexQueryRecommendedNewsletters = "7263823273662354"
	mexQueryNewsletterSubscribers  = "9800646650009898"
	mexMutationUpdateNewsletter    = "7150902998257522"
)

type updateNewsletterParams struct {
	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
}

func updateNewsletter(ctx context.Context, client *whatsmeow.Client, jid types.JID, params updateNewsletterParams) (*types.NewsletterMetadata, error) {
	updates := map[string]any{}
	if params.Name != "" {
		updates["name"] = params.Name
	}
	if params.Description != "" {
		updates["description"] = params.Description
	}
	resp, err := client.DangerousInternals().SendMexIQ(ctx, mexMutationUpdateNewsletter, map[string]any{
		"newsletter_id": jid.String(),
		"updates":       updates,
	})
	if err != nil {
		return nil, err
	}
	var respData struct {
		Newsletter *types.NewsletterMetadata `json:"xwa2_newsletter_update"`
	}
	if err = json.Unmarshal(resp, &respData); err != nil {
		return nil, err
	}
	return respData.Newsletter, nil
}

func getNewsletterSubscribers(ctx context.Context, client *whatsmeow.Client, jid types.JID, count int) (json.RawMessage, error) {
	if count <= 0 {
		count = 50
	}
	return client.DangerousInternals().SendMexIQ(ctx, mexQueryNewsletterSubscribers, map[string]any{
		"input": map[string]any{
			"newsletter_id": jid.String(),
			"count":         count,
		},
	})
}

func getRecommendedNewsletters(ctx context.Context, client *whatsmeow.Client, countryCodes []string, limit int) (json.RawMessage, error) {
	if limit <= 0 {
		limit = 20
	}
	return client.DangerousInternals().SendMexIQ(ctx, mexQueryRecommendedNewsletters, map[string]any{
		"input": map[string]any{
			"limit":         limit,
			"country_codes": countryCodes,
		},
	})
}
