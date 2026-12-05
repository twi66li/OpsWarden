FROM docker:27-cli AS docker
FROM python:3.11-slim
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
WORKDIR /opt/agent
COPY pyproject.toml ./
COPY opspilot_agent ./opspilot_agent
RUN pip install --no-cache-dir .
ENTRYPOINT ["opspilot-agent"]
