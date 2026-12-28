FROM python:3.12-alpine3.24
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY src/ .
RUN useradd --create-home appuser
USER appuser
EXPOSE 4002
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "4002"]