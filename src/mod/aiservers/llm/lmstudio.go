package llm

import (
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strings"
)

/*
	LM Studio

	It answers chat completions like OpenAI, so only the address and the model
	list are its own: people paste any of its addresses, and its list for
	OpenAI clients mixes models that cannot chat with those that can.
*/

// lmstudioRoot returns the address of the server without the path of an API,
// for example http://localhost:1234.
func lmstudioRoot(endpoint string) string {
	root := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if root == "" {
		return ""
	}
	if !strings.Contains(root, "://") {
		root = "http://" + root
	}
	for _, path := range []string{"/chat/completions", "/responses", "/models", "/api/v1", "/api/v0", "/v1", "/api"} {
		root = strings.TrimRight(strings.TrimSuffix(root, path), "/")
	}
	return root
}

// listModelsLMStudio lists the downloaded models that can chat, those in
// memory first. Older versions lack the newer lists. The server answers
// unknown paths with status 200 too, so only what is in the answer counts.
func (c *Client) listModelsLMStudio() ([]string, error) {
	root := lmstudioRoot(c.Endpoint)
	type entry struct {
		id     string
		loaded bool
	}
	var found []entry
	add := func(id string, kind string, loaded bool) {
		if strings.TrimSpace(id) != "" && (kind == "" || kind == "llm" || kind == "vlm") {
			found = append(found, entry{id, loaded})
		}
	}

	var v1 struct {
		Models []struct {
			Type   string            `json:"type"`
			Key    string            `json:"key"`
			Loaded []json.RawMessage `json:"loaded_instances"`
		} `json:"models"`
	}
	var v0 struct {
		Data []struct {
			ID    string `json:"id"`
			Type  string `json:"type"`
			State string `json:"state"`
		} `json:"data"`
	}
	err := c.getJSON(root+"/api/v1/models", &v1)
	var ae *apiError
	if errors.As(err, &ae) && (ae.status == http.StatusUnauthorized || ae.status == http.StatusForbidden) {
		return nil, err //the token is wrong, the older lists would say the same
	}
	if len(v1.Models) > 0 {
		for _, m := range v1.Models {
			add(m.Key, m.Type, len(m.Loaded) > 0)
		}
	} else if err = c.getJSON(root+"/api/v0/models", &v0); len(v0.Data) > 0 {
		for _, m := range v0.Data {
			add(m.ID, m.Type, m.State == "loaded")
		}
	} else {
		return c.listModelsOpenAI()
	}

	sort.SliceStable(found, func(a, b int) bool { return found[a].loaded && !found[b].loaded })
	models := []string{}
	for _, m := range found {
		models = append(models, m.id)
	}
	return models, nil
}
