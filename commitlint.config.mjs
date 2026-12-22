// Conventional Commits (https://www.conventionalcommits.org) validado em CI nos pull requests.
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Mensagens em português com nomes próprios e siglas (ex.: SMTP, Stripe) no assunto.
    'subject-case': [0],
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
  },
};
