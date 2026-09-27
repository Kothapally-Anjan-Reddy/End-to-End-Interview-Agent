### Project Title:
Building a Transformer-Based Language Model from Scratch: Pretraining, Sentiment Fine-Tuning, and Retrieval-Augmented Generation

### Project Description (task, data, evaluation metrics):
We implement a decoder-only causal language model from scratch — custom BPE tokenizer, self-attention, positional encoding, and layer normalization — and pretrain it on the TinyStories dataset for next-token prediction. We implement greedy, beam search, top-k, and top-p decoding manually, add a hand-built LoRA (PEFT) module to fine-tune the model for sentiment classification (IMDB subset), and build a minimal retrieval-augmented generation (RAG) pipeline with a custom TF-IDF/embedding-based retriever. Evaluation: training/validation perplexity for the base LM, qualitative comparison across decoding strategies, sentiment classification accuracy/F1 after fine-tuning, and a bias/hallucination check on a small held-out prompt set.   
