package llm

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

/*
	How much a model can take in

	Most servers tell the context size of their models, each in its own way.
	A server that runs models itself (Ollama, LM Studio, llama.cpp) often loads
	one with less than it was made for, and what counts is the size in use.
*/

// ContextSize is what a server says about one model.
type ContextSize struct {
	Tokens int  //0 when the server does not say
	InUse  bool //the size the model runs with; false for what it was made for, which a local server may not give it
}

// ContextSize asks the server how many tokens the model can take in. Servers
// that do not know answer with zero tokens and no error.
func (c *Client) ContextSize(model string) (ContextSize, error) {
	if model = strings.TrimSpace(model); model == "" {
		return ContextSize{}, nil
	}
	switch c.APIFormat {
	case FormatAnthropic:
		return c.contextSizeAnthropic(model)
	case FormatLMStudio:
		return c.contextSizeLMStudio(model)
	case FormatResponses:
		return ContextSize{}, nil //its model list has names only
	}
	return c.contextSizeOpenAI(model)
}

func (c *Client) contextSizeAnthropic(model string) (ContextSize, error) {
	var info struct {
		MaxInput int `json:"max_input_tokens"`
	}
	address := strings.TrimSuffix(anthropicURL(c.Endpoint), "/messages") + "/models/" + url.PathEscape(model)
	err := c.getJSON(address, &info)
	return ContextSize{info.MaxInput, info.MaxInput > 0}, err
}

func (c *Client) contextSizeLMStudio(model string) (ContextSize, error) {
	root := lmstudioRoot(c.Endpoint)
	var v1 struct {
		Models []struct {
			Key    string `json:"key"`
			Max    int    `json:"max_context_length"`
			Loaded []struct {
				ID     string `json:"id"`
				Config struct {
					Context int `json:"context_length"`
				} `json:"config"`
			} `json:"loaded_instances"`
		} `json:"models"`
	}
	if err := c.getJSON(root+"/api/v1/models", &v1); err != nil {
		return ContextSize{}, err
	}
	for _, m := range v1.Models {
		for _, l := range m.Loaded {
			if (l.ID == model || m.Key == model) && l.Config.Context > 0 {
				return ContextSize{l.Config.Context, true}, nil
			}
		}
		if m.Key == model {
			return ContextSize{m.Max, false}, nil
		}
	}

	var v0 struct {
		Data []struct {
			ID     string `json:"id"`
			Max    int    `json:"max_context_length"`
			Loaded int    `json:"loaded_context_length"`
		} `json:"data"`
	}
	err := c.getJSON(root+"/api/v0/models", &v0)
	for _, m := range v0.Data {
		if m.ID == model && m.Loaded > 0 {
			return ContextSize{m.Loaded, true}, nil
		} else if m.ID == model {
			return ContextSize{m.Max, false}, nil
		}
	}
	return ContextSize{}, err
}

// contextSizeOpenAI looks for the size in the model list, where OpenRouter,
// vLLM, llama.cpp, Groq, Mistral and others put it, and asks Ollama for it.
func (c *Client) contextSizeOpenAI(model string) (ContextSize, error) {
	base := strings.TrimSuffix(strings.TrimRight(c.Endpoint, "/"), "/models")
	var list struct {
		Data []struct {
			ID            string `json:"id"`
			ContextLength int    `json:"context_length"`     //OpenRouter, Together
			ContextWindow int    `json:"context_window"`     //Groq
			MaxModelLen   int    `json:"max_model_len"`      //vLLM
			MaxContext    int    `json:"max_context_length"` //Mistral
			Meta          struct {
				Context int `json:"n_ctx"` //llama.cpp
				Trained int `json:"n_ctx_train"`
			} `json:"meta"`
		} `json:"data"`
	}
	err := c.getJSON(base+"/models", &list)
	for _, m := range list.Data {
		if m.ID != model {
			continue
		}
		for _, n := range []int{m.Meta.Context, m.ContextLength, m.ContextWindow, m.MaxModelLen, m.MaxContext} {
			if n > 0 {
				return ContextSize{n, true}, nil
			}
		}
		if m.Meta.Trained > 0 {
			return ContextSize{m.Meta.Trained, false}, nil
		}
	}
	if size := c.contextSizeOllama(strings.TrimSuffix(base, "/v1"), model); size.Tokens > 0 {
		return size, nil
	}
	return ContextSize{}, err
}

// contextSizeOllama asks the API of Ollama itself, which other servers do not
// have, so that errors mean nothing.
func (c *Client) contextSizeOllama(root string, model string) ContextSize {
	var running struct {
		Models []struct {
			Name    string `json:"name"`
			Context int    `json:"context_length"`
		} `json:"models"`
	}
	if c.getJSON(root+"/api/ps", &running) != nil {
		return ContextSize{}
	}
	for _, m := range running.Models {
		if (m.Name == model || m.Name == model+":latest") && m.Context > 0 {
			return ContextSize{m.Context, true}
		}
	}
	//not loaded: the size it was made for, under the name of its architecture
	question, _ := json.Marshal(map[string]string{"model": model})
	req, err := http.NewRequest("POST", root+"/api/show", strings.NewReader(string(question)))
	if err != nil {
		return ContextSize{}
	}
	req.Header.Set("Content-Type", "application/json")
	var info struct {
		ModelInfo map[string]interface{} `json:"model_info"`
	}
	if c.doJSON(req, &info) != nil {
		return ContextSize{}
	}
	for key, value := range info.ModelInfo {
		if n, ok := value.(float64); ok && n > 0 && strings.HasSuffix(key, ".context_length") {
			return ContextSize{int(n), false}
		}
	}
	return ContextSize{}
}
